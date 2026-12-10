#include "qt_app.h"

#include "hashwick-qt/src/bridge.cxxqt.h"
#include "main_window.h"

namespace hashwick_qt {

QApplication *hw_create_application(int *argc, unsigned char **argv) {
    auto *app = new QApplication(*argc, reinterpret_cast<char **>(argv));
    app->setApplicationName(QStringLiteral("Hashwick"));
    app->setOrganizationName(QStringLiteral("Hashwick"));
    return app;
}

int hw_exec(QApplication *application) {
    const int code = application->exec();
    delete application;
    return code;
}

QMainWindow *hw_show_main_window(QObject *backend_qobject) {
    auto *window = new MainWindow(static_cast<Backend *>(backend_qobject));
    window->show();
    return window;
}

QObject *hw_create_backend() { return new Backend(); }

void hw_delete_backend(QObject *backend_qobject) { delete backend_qobject; }

} // namespace hashwick_qt
