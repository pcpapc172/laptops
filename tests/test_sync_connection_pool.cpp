#include <QCoreApplication>
#include <QElapsedTimer>
#include <QJsonDocument>
#include <QJsonArray>
#include <QTcpServer>
#include <QTcpSocket>
#include <QTemporaryDir>
#include <QThread>
#include <QDebug>
#include <cstdlib>
#include "../src/db/DatabaseManager.h"
#include "../src/sync/SyncStorage.h"
#include "../src/sync/SyncEngine.h"

static void check(bool ok,const char* message) {
    if(!ok){qCritical()<<message<<SyncEngine::instance().status();std::exit(1);}
}
template<class F> bool until(F predicate,int timeout) {
    QElapsedTimer elapsed;elapsed.start();
    while(elapsed.elapsed()<timeout){QCoreApplication::processEvents();if(predicate())return true;QThread::msleep(5);}
    return false;
}
int main(int argc,char** argv) {
    QCoreApplication app(argc,argv);QTemporaryDir temp;
    qputenv("LAPTOPS_DATA_DIR",temp.path().toUtf8());qputenv("LAPTOPS_SYNC_TEST","1");
    check(DatabaseManager::instance().initDatabase(),"isolated database");
    QTcpServer server;check(server.listen(QHostAddress::LocalHost),"test listener");
    const QString epoch=QString(32,'1');bool poisonExisting=false,edgeBlocked=false;int accepted=0,stalled=0;
    QObject::connect(&server,&QTcpServer::newConnection,&app,[&]{
        while(server.hasPendingConnections()) {
            auto* socket=server.nextPendingConnection();++accepted;
            // Only connections accepted before the simulated path failure stall.
            const bool oldConnection=!poisonExisting;
            QObject::connect(socket,&QTcpSocket::readyRead,socket,[&,socket,oldConnection]{
                QByteArray buffer=socket->property("requestBuffer").toByteArray()+socket->readAll();
                for(;;) {
                    int end=buffer.indexOf("\r\n\r\n");if(end<0)break;
                    const QByteArray header=buffer.left(end);int length=0;
                    for(auto line:header.split('\n'))if(line.toLower().startsWith("content-length:"))length=line.mid(15).trimmed().toInt();
                    if(buffer.size()<end+4+length)break;
                    const QByteArray path=header.split(' ').value(1);buffer.remove(0,end+4+length);
                    if(edgeBlocked) {
                        edgeBlocked=false;
                        socket->write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 17\r\n\r\nerror code: 1010\n");
                        socket->disconnectFromHost();continue;
                    }
                    if(poisonExisting&&oldConnection){++stalled;continue;}
                    QJsonObject body;
                    if(path=="/v1/login")body={{"protocol",1},{"token","test-session"},{"instance_id",epoch},
                        {"edit_policy","changed_fields_last_writer"},{"user",QJsonObject{{"id",QString(32,'2')},{"username","test"},{"display_name","Test"},{"role","admin"}}}};
                    else if(path=="/v1/snapshot")body={{"protocol",1},{"instance_id",epoch},{"cursor",0},{"entities",QJsonArray{}},{"role","admin"},{"edit_policy","changed_fields_last_writer"}};
                    else body={{"instance_id",epoch},{"cursor",0},{"has_more",false},{"transactions",QJsonArray{}},{"role","admin"}};
                    const QByteArray json=QJsonDocument(body).toJson(QJsonDocument::Compact);
                    socket->write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: keep-alive\r\nContent-Length: "+QByteArray::number(json.size())+"\r\n\r\n"+json);
                }
                socket->setProperty("requestBuffer",buffer);
            });
        }
    });
    SyncStorage::setSetting("endpoint","http://127.0.0.1:"+QString::number(server.serverPort()));
    auto& sync=SyncEngine::instance();sync.login("test","test-password");
    check(until([&]{return sync.status().startsWith("متصل");},5000),"initial keep-alive sync");
    const int before=accepted;poisonExisting=true;sync.synchronize();
    check(until([&]{return stalled>0;},2000),"request uses existing pooled connection");
    check(until([&]{return !sync.busy()&&sync.status().startsWith("متصل");},24000),"timeout recovers automatically through a fresh connection");
    check(accepted>before,"stalled connection was replaced");
    check(SyncStorage::count("pending")==0,"no pending writes lost");
    poisonExisting=false;edgeBlocked=true;sync.synchronize();
    check(until([&]{return !sync.busy()&&sync.status().startsWith("متصل");},6000),"Cloudflare edge rejection retries without locking the account");
    check(sync.unlocked(),"edge rejection preserves offline access");
    sync.logout();qInfo()<<"Stalled keep-alive connection recovered without restarting the app.";
}
