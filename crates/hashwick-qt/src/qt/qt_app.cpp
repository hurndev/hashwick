#include "qt_app.h"

#include "hashwick-qt/src/bridge.cxxqt.h"
#include "main_window.h"

#include <QDir>
#include <QFile>
#include <QStandardPaths>
#include <QTextStream>

namespace hashwick_qt {

namespace {

// Best-effort XDG icon + desktop-entry install (mirrors the GTK client's
// install_desktop_integration): Wayland compositors resolve a window's icon
// from its desktop file / icon theme rather than an in-process icon, so an
// unpackaged binary otherwise shows a generic placeholder.
void installDesktopIntegration() {
    const QString dataHome = QStandardPaths::writableLocation(QStandardPaths::GenericDataLocation);
    if (dataHome.isEmpty())
        return;

    for (const int size : {16, 24, 32, 48, 64, 128, 256, 512}) {
        const QString dir = QStringLiteral("%1/icons/hicolor/%2x%2/apps").arg(dataHome).arg(size);
        const QString path = dir + QStringLiteral("/hashwick.png");
        if (QFile::exists(path))
            continue;
        QDir().mkpath(dir);
        hashwickMarkPixmap(size).save(path, "PNG");
    }

    const QString appsDir = dataHome + QStringLiteral("/applications");
    const QString desktopPath = appsDir + QStringLiteral("/hashwick.desktop");
    if (!QFile::exists(desktopPath)) {
        QDir().mkpath(appsDir);
        QFile file(desktopPath);
        if (file.open(QIODevice::WriteOnly | QIODevice::Text)) {
            QTextStream out(&file);
            out << "[Desktop Entry]\n"
                << "Type=Application\n"
                << "Name=Hashwick\n"
                << "Comment=Trust-minimized desktop client for verified digital goods\n"
                << "Exec=" << QCoreApplication::applicationFilePath() << "\n"
                << "Icon=hashwick\n"
                << "Categories=Network;\n"
                << "Terminal=false\n";
        }
    }
}

} // namespace

QApplication *hw_create_application(int *argc, unsigned char **argv) {
    auto *app = new QApplication(*argc, reinterpret_cast<char **>(argv));
    app->setApplicationName(QStringLiteral("Hashwick"));
    app->setOrganizationName(QStringLiteral("Hashwick"));
    // Keep in sync with the crate version in Cargo.toml.
    app->setApplicationVersion(QStringLiteral("0.2.0"));
    app->setDesktopFileName(QStringLiteral("hashwick"));
    app->setWindowIcon(hashwickAppIcon());
    installDesktopIntegration();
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
