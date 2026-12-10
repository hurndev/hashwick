#pragma once

#include <QApplication>
#include <QMainWindow>
#include <QObject>

namespace hashwick_qt {
// Declarations matching the CXX bridge in src/bridge.rs (opaque ::QApplication /
// ::QMainWindow / ::QObject types; argv travels as unsigned char**).
QApplication *hw_create_application(int *argc, unsigned char **argv);
int hw_exec(QApplication *application);
QMainWindow *hw_show_main_window(QObject *backend_qobject);
QObject *hw_create_backend();
void hw_delete_backend(QObject *backend_qobject);
} // namespace hashwick_qt
