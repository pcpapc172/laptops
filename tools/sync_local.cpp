#include <QCoreApplication>
#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QEventLoop>
#include <QTimer>
#include <QJsonDocument>
#include <QJsonArray>
#include <QFile>
#include <QUrl>
#include <QDebug>
#include "../src/db/DatabaseManager.h"
#include "../src/sync/SyncStorage.h"

// Private maintenance helper: credential is supplied through stdin, never argv.
// Uses the application's projection/receipt code instead of editing tables by hand.
int main(int argc,char** argv) {
    QCoreApplication app(argc,argv);QFile input;
    if(!input.open(stdin,QIODevice::ReadOnly))return 1;
    const auto config=QJsonDocument::fromJson(input.readAll()).object();
    const QString endpoint=config["endpoint"].toString();
    if(!QStringList{"https://laptops.pcpapc172.ir","https://laptops-cf.pcpapc172.ir"}.contains(endpoint)||config["secret"].toString().isEmpty())return 2;
    if(!DatabaseManager::instance().initDatabase()){qCritical()<<"Cannot open local database";return 3;}
    QNetworkAccessManager network;int accepted=0,conflicts=0;bool pullOnly=false;
    for(int round=0;round<100;++round) {
        const QString instance=SyncStorage::setting("instance_id");
        const auto batches=instance.isEmpty()||pullOnly?QJsonArray():SyncStorage::pendingBatches();
        if(!pullOnly&&!instance.isEmpty()&&SyncStorage::count("pending")&&batches.isEmpty())return 4;
        QJsonObject body{{"protocol",2},{"instance_id",instance},{"after",SyncStorage::setting("cursor").toInt()},
            {"user_id",SyncStorage::setting("user_id")},{"device_id",SyncStorage::deviceId()},{"batches",batches}};
        QJsonObject envelope;bool success=false;
        for(int attempt=0;attempt<3&&!success;++attempt) {
            QNetworkRequest request(QUrl(endpoint+"/__migration/sync"));
            request.setHeader(QNetworkRequest::ContentTypeHeader,"application/json");
            request.setRawHeader("Authorization","Bearer "+config["secret"].toString().toUtf8());
            request.setRawHeader("User-Agent","LaptopManagerMaintenance/2");
            request.setRawHeader("Connection","close");
            request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,QNetworkRequest::ManualRedirectPolicy);
            auto* reply=network.post(request,QJsonDocument(body).toJson(QJsonDocument::Compact));
            QEventLoop loop;QTimer timeout;timeout.setSingleShot(true);
            QObject::connect(&timeout,&QTimer::timeout,reply,&QNetworkReply::abort);
            QObject::connect(reply,&QNetworkReply::finished,&loop,&QEventLoop::quit);
            timeout.start(15000);loop.exec();timeout.stop();
            int status=reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
            QJsonParseError parse;auto document=QJsonDocument::fromJson(reply->readAll(),&parse);
            success=reply->error()==QNetworkReply::NoError&&status==200&&parse.error==QJsonParseError::NoError;
            if(success)envelope=document.object();
            else {
                qWarning()<<"Maintenance request failed; HTTP"<<status<<"network"<<int(reply->error());
                network.clearConnectionCache();
                if(status>=400&&status<500&&status!=408&&status!=429){reply->deleteLater();return 5;}
            }
            reply->deleteLater();
        }
        if(!success)return 6;
        const auto results=envelope["results"].toArray();bool snapshot=envelope["snapshot"].isObject();
        if(envelope["protocol"].toInt()!=2||!envelope["results"].isArray()||
           (snapshot?!results.isEmpty():results.size()!=batches.size()))return 7;
        for(int i=0;i<results.size();++i)if(results[i].toObject()["id"]!=batches[i].toObject()["id"])return 8;
        for(const auto& value:results) {
            auto result=value.toObject();if(!SyncStorage::recordResult(result))return 9;
            if(result["status"]=="accepted")++accepted;else ++conflicts;
        }
        const auto feed=envelope["feed"].toObject();
        if(!(snapshot?SyncStorage::applySnapshot(envelope["snapshot"].toObject()):SyncStorage::applyChanges(feed)))return 10;
        SyncStorage::recoverStaleEdits();pullOnly=feed["has_more"].toBool();
        if(!pullOnly&&!SyncStorage::count("pending")) {
            QFile output;output.open(stdout,QIODevice::WriteOnly);
            output.write(QJsonDocument(QJsonObject{{"accepted",accepted},{"new_conflicts",conflicts},
                {"pending",SyncStorage::count("pending")},{"conflicts",SyncStorage::count("conflict")},
                {"cursor",SyncStorage::setting("cursor")},{"instance_id",SyncStorage::setting("instance_id")}}).toJson(QJsonDocument::Compact));
            return 0;
        }
    }
    return 11;
}
