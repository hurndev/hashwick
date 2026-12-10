fn main() {
    cxx_qt_build::CxxQtBuilder::new()
        .file("src/bridge.rs")
        .cpp_file("src/qt/main_window.h")
        .cpp_file("src/qt/qt_app.cpp")
        .cpp_file("src/qt/main_window.cpp")
        .include_dir("src/qt")
        .qt_module("Core")
        .qt_module("Gui")
        .qt_module("Widgets")
        .qt_module("Svg")
        .build();
}
