#include "main_window.h"

#include "hashwick-qt/src/bridge.cxxqt.h"
#include <rust/cxx.h>

#include <QAction>
#include <QApplication>
#include <QBoxLayout>
#include <QClipboard>
#include <QColor>
#include <QComboBox>
#include <QDesktopServices>
#include <QFileDialog>
#include <QFont>
#include <QFrame>
#include <QFormLayout>
#include <QGroupBox>
#include <QGuiApplication>
#include <QHeaderView>
#include <QScreen>
#include <QInputDialog>
#include <QJsonArray>
#include <QJsonDocument>
#include <QLabel>
#include <QLineEdit>
#include <QMenu>
#include <QMenuBar>
#include <QMessageBox>
#include <QPainter>
#include <QPaintEvent>
#include <QPlainTextEdit>
#include <QProgressBar>
#include <QSet>
#include <QSvgRenderer>
#include <QPixmap>
#include <QPushButton>
#include <QScrollArea>
#include <QScrollBar>
#include <QSignalBlocker>
#include <QSpinBox>
#include <QSplitter>
#include <QStandardItemModel>
#include <QStandardPaths>
#include <QStatusBar>
#include <QTableView>
#include <QTabWidget>
#include <QTimer>
#include <QUrl>
#include <QVBoxLayout>
#include <QWidget>

namespace {

const char *kOkColor = "#0B7A57";
const char *kWarnColor = "#A16207";
const char *kBadColor = "#B42318";
const char *kInfoColor = "#5724E6";

QJsonObject parseObject(const QString &json) {
    const QJsonDocument doc = QJsonDocument::fromJson(json.toUtf8());
    return doc.isObject() ? doc.object() : QJsonObject{};
}

QString str(const QJsonObject &obj, const char *key) {
    return obj.value(QLatin1String(key)).toString();
}

bool boolean(const QJsonObject &obj, const char *key) {
    return obj.value(QLatin1String(key)).toBool(false);
}

void clearLayout(QLayout *layout);

// Deletes one item already removed from its layout with takeAt(), plus
// everything it owns.
//
// Ownership note (Qt 6): a child layout's item in its parent layout is
// embedded in the child layout's own allocation, so `delete childLayout`
// frees the item as well. Deleting the item afterwards is a
// use-after-free (ASan: headerRow allocated at the QHBoxLayout `new`,
// freed by `delete child`, then read by `delete item`) and, in plain
// builds, segfaults once the freed memory is reused as a QLayout.
void deleteTakenItem(QLayoutItem *item) {
    if (!item)
        return;
    if (QWidget *widget = item->widget()) {
        delete widget;
        delete item;
    } else if (QLayout *child = item->layout()) {
        clearLayout(child);
        delete child; // frees the embedded item too; do not delete item
    } else {
        delete item; // spacer item: owned solely by the caller
    }
}

void clearLayout(QLayout *layout) {
    if (!layout)
        return;
    while (QLayoutItem *item = layout->takeAt(0))
        deleteTakenItem(item);
}

// Clears all but the last item (the trailing stretch in the inspector
// layouts built by scrollableInspector()/buildVaultPage()).
void clearLayoutKeepLast(QLayout *layout) {
    if (!layout)
        return;
    while (layout->count() > 1)
        deleteTakenItem(layout->takeAt(0));
}

// Inserts zero-width spaces so word wrap can break long unbreakable tokens
// (hashes, creator IDs, URLs). Without this the inspector's minimum width is
// driven by the longest token and text is clipped behind a horizontal
// scrollbar instead of wrapping. Display-only: copy actions keep the
// original string.
QString breakable(const QString &text) {
    QString result;
    result.reserve(text.size() + text.size() / 12 + 1);
    int run = 0;
    for (const QChar ch : text) {
        result.push_back(ch);
        if (ch == QLatin1Char(' ') || ch == QLatin1Char('\n'))
            run = 0;
        else if (++run >= 12) {
            result.push_back(QChar(0x200B));
            run = 0;
        }
    }
    return result;
}

QLabel *makeLabel(const QString &text, QWidget *parent = nullptr) {
    auto *label = new QLabel(text, parent);
    label->setAlignment(Qt::AlignLeft | Qt::AlignVCenter);
    label->setTextInteractionFlags(Qt::TextSelectableByMouse);
    return label;
}

QLabel *hintLabel(const QString &text, QWidget *parent = nullptr) {
    auto *label = makeLabel(breakable(text), parent);
    label->setWordWrap(true);
    label->setStyleSheet(QStringLiteral("color: #6E6A85;"));
    return label;
}

QLabel *coloredLabel(const QString &text, const QString &kind, QWidget *parent = nullptr) {
    auto *label = makeLabel(breakable(text), parent);
    label->setWordWrap(true);
    const char *color = kind == QLatin1String("ok")      ? kOkColor
                        : kind == QLatin1String("warn")  ? kWarnColor
                        : kind == QLatin1String("bad")   ? kBadColor
                        : kind == QLatin1String("info") ? kInfoColor
                                                         : nullptr;
    if (color)
        label->setStyleSheet(QStringLiteral("color: %1;").arg(QLatin1String(color)));
    return label;
}

QLabel *pillLabel(const QString &text, const QString &kind, QWidget *parent = nullptr) {
    auto *label = new QLabel(text, parent);
    label->setAlignment(Qt::AlignCenter);
    const char *bg = "#EDE6FF";
    const char *fg = kInfoColor;
    if (kind == QLatin1String("ok")) {
        bg = "#DFF8EF";
        fg = kOkColor;
    } else if (kind == QLatin1String("warn")) {
        bg = "#FEF3C7";
        fg = kWarnColor;
    } else if (kind == QLatin1String("bad")) {
        bg = "#FDE8E8";
        fg = kBadColor;
    }
    label->setStyleSheet(QStringLiteral(
                             "background: %1; color: %2; border-radius: 3px; padding: 1px 6px;")
                             .arg(QLatin1String(bg), QLatin1String(fg)));
    label->setSizePolicy(QSizePolicy::Maximum, QSizePolicy::Fixed);
    return label;
}

QPushButton *makeButton(const QString &text, QWidget *parent = nullptr) {
    auto *button = new QPushButton(parent);
    // Escape '&' so it renders literally instead of being consumed as a
    // mnemonic marker ("Verify & Load" would otherwise show as "Verify Load").
    button->setText(QString(text).replace(QLatin1Char('&'), QLatin1String("&&")));
    return button;
}

QGroupBox *makeSection(const QString &title, QBoxLayout *parentLayout) {
    auto *group = new QGroupBox(title);
    group->setLayout(new QVBoxLayout(group));
    group->layout()->setContentsMargins(8, 8, 8, 8);
    parentLayout->addWidget(group);
    return group;
}

QVBoxLayout *sectionLayout(QGroupBox *group) {
    return static_cast<QVBoxLayout *>(group->layout());
}

void addCopyButton(QLayout *row, const QString &value) {
    auto *button = makeButton(QStringLiteral("Copy"));
    button->setMaximumWidth(64);
    QObject::connect(button, &QPushButton::clicked, button, [value]() {
        QApplication::clipboard()->setText(value);
    });
    row->addWidget(button);
}

// Dense key/value row mirroring the GTK inspector's `kv_row`.
void addKvRow(QBoxLayout *parent, const QString &key, const QString &value, bool copyable = false,
              bool mono = false) {
    auto *row = new QHBoxLayout();
    auto *keyLabel = makeLabel(breakable(key), nullptr);
    keyLabel->setMinimumWidth(0);
    keyLabel->setStyleSheet(QStringLiteral("color: #6E6A85; font-weight: 600;"));
    keyLabel->setSizePolicy(QSizePolicy::Maximum, QSizePolicy::Preferred);
    row->addWidget(keyLabel);
    auto *valueLabel = makeLabel(breakable(value));
    valueLabel->setWordWrap(true);
    valueLabel->setMinimumWidth(0);
    valueLabel->setToolTip(value);
    valueLabel->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Preferred);
    if (mono) {
        QFont font = valueLabel->font();
        font.setFamily(QStringLiteral("monospace"));
        valueLabel->setFont(font);
    }
    row->addWidget(valueLabel, 1);
    if (copyable && !value.isEmpty())
        addCopyButton(row, value);
    parent->addLayout(row);
}

void addChecklistRow(QBoxLayout *parent, const QString &label, bool done) {
    auto *row = new QHBoxLayout();
    auto *mark = makeLabel(done ? QStringLiteral("✓") : QStringLiteral("○"));
    mark->setStyleSheet(
        QStringLiteral("color: %1; font-weight: bold;").arg(done ? QLatin1String(kOkColor)
                                                                  : QLatin1String(kWarnColor)));
    mark->setSizePolicy(QSizePolicy::Maximum, QSizePolicy::Preferred);
    row->addWidget(mark);
    row->addWidget(makeLabel(label), 1);
    parent->addLayout(row);
}

QTableView *makeTable(QStandardItemModel *model, const QStringList &headers,
                      const QVector<int> &widths) {
    auto *view = new QTableView();
    view->setModel(model);
    model->setHorizontalHeaderLabels(headers);
    view->setSelectionBehavior(QAbstractItemView::SelectRows);
    view->setSelectionMode(QAbstractItemView::SingleSelection);
    view->setEditTriggers(QAbstractItemView::NoEditTriggers);
    view->setAlternatingRowColors(true);
    view->verticalHeader()->setVisible(false);
    QHeaderView *header = view->horizontalHeader();
    header->setSectionResizeMode(QHeaderView::Interactive);
    header->setStretchLastSection(false);
    for (int i = 0; i < widths.size() && i < headers.size(); ++i)
        header->resizeSection(i, widths[i]);
    return view;
}

QStandardItem *makeItem(const QString &text) {
    auto *item = new QStandardItem(text);
    item->setEditable(false);
    item->setToolTip(text);
    return item;
}

QString sanitizeComponent(const QString &raw) {
    QString cleaned;
    for (const QChar ch : raw.trimmed()) {
        if (ch.isLetterOrNumber() || ch == QLatin1Char('-') || ch == QLatin1Char('_') ||
            ch == QLatin1Char('.'))
            cleaned.push_back(ch);
        else
            cleaned.push_back(QLatin1Char('_'));
    }
    while (!cleaned.isEmpty() && (cleaned.front() == QLatin1Char('.') || cleaned.front() == QLatin1Char('_')))
        cleaned.remove(0, 1);
    while (!cleaned.isEmpty() && (cleaned.back() == QLatin1Char('.') || cleaned.back() == QLatin1Char('_')))
        cleaned.chop(1);
    return cleaned.isEmpty() ? QStringLiteral("listing") : cleaned;
}

QString atomicToDecimal(qint64 atomic, qint64 perCoin) {
    if (perCoin <= 0)
        return QString::number(atomic);
    const qint64 whole = atomic / perCoin;
    qint64 remainder = atomic % perCoin;
    if (remainder == 0)
        return QString::number(whole);
    const int digits = QString::number(perCoin - 1).size();
    QString fraction = QString::number(remainder).rightJustified(digits, QLatin1Char('0'));
    while (fraction.endsWith(QLatin1Char('0')))
        fraction.chop(1);
    return QStringLiteral("%1.%2").arg(whole).arg(fraction);
}

QString groupThousands(qint64 value) {
    const QString digits = QString::number(value);
    QString grouped;
    for (int i = 0; i < digits.size(); ++i) {
        if (i > 0 && (digits.size() - i) % 3 == 0)
            grouped.push_back(QLatin1Char(','));
        grouped.push_back(digits[i]);
    }
    return grouped;
}

QString formatCoinsWith(const QString &coin, qint64 atomic, qint64 perCoin, const QString &minor) {
    return QStringLiteral("%1 %2 (%3 %4)")
        .arg(atomicToDecimal(atomic, perCoin), coin, groupThousands(atomic), minor);
}

QWidget *scrollableInspector(QWidget *&container, QBoxLayout *&layout) {
    auto *scroll = new QScrollArea();
    scroll->setWidgetResizable(true);
    scroll->setHorizontalScrollBarPolicy(Qt::ScrollBarAsNeeded);
    container = new QWidget(scroll);
    layout = new QVBoxLayout(container);
    layout->setContentsMargins(8, 8, 8, 8);
    layout->setSpacing(10);
    layout->addStretch(1);
    scroll->setWidget(container);
    scroll->setMinimumWidth(140);
    return scroll;
}

// Keep a table's splitter pane attached to its columns (plus frame/scrollbar
// allowance) so the inspector pane sits flush against the last column: shrinking a
// column hands the freed width to the inspector, growing one takes it back. The
// container minimum is the column total, so the table can never be covered; there is
// deliberately no maximum, so dragging the splitter handle right still works manually
// (the next column resize snaps the pane back to the attached width).
void attachTableToSplitter(QSplitter *splitter, QWidget *tableContainer, QTableView *view) {
    auto *header = view->horizontalHeader();
    // The last column stretches to fill whatever pane width it is given, so the
    // table's right edge stays attached to the inspector's left edge even when the
    // pane is dragged wider than the columns' natural total. The pane minimum below
    // therefore counts the last column at its natural (unstretched) width only.
    header->setStretchLastSection(true);
    const int lastIndex = header->count() - 1;
    const int lastNatural = lastIndex >= 0 ? header->sectionSize(lastIndex) : 0;
    const auto update = [splitter, tableContainer, view, header, lastIndex, lastNatural](bool snapToTable) {
        int total = lastNatural;
        for (int section = 0; section < header->count(); ++section) {
            if (section != lastIndex)
                total += header->sectionSize(section);
        }
        const QScrollBar *vbar = view->verticalScrollBar();
        const int allowance =
            2 * view->frameWidth() + 6 + (vbar && vbar->isVisible() ? vbar->width() : 0);
        const int target = total + allowance;
        tableContainer->setMinimumWidth(target);
        if (snapToTable && splitter->width() > 0) {
            const int inspector = qMax(0, splitter->width() - target - splitter->handleWidth());
            splitter->setSizes({target, inspector});
        }
    };
    // Resizing a non-last column re-attaches the pane to the new total. The last
    // column is stretch-driven, so its own resize events do not move the pane.
    QObject::connect(header, &QHeaderView::sectionResized, view,
                     [update, lastIndex](int logicalIndex, int, int) {
                         if (logicalIndex != lastIndex)
                             update(true);
                     });
    // The vertical scrollbar appearing/disappearing changes the viewport width;
    // model changes only refresh the minimum, never undo a manual pane size.
    if (auto *model = view->model()) {
        QObject::connect(model, &QAbstractItemModel::rowsInserted, view,
                         [update](const QModelIndex &, int, int) { update(false); });
        QObject::connect(model, &QAbstractItemModel::rowsRemoved, view,
                         [update](const QModelIndex &, int, int) { update(false); });
        QObject::connect(model, &QAbstractItemModel::modelReset, view,
                         [update]() { update(false); });
        QObject::connect(model, &QAbstractItemModel::layoutChanged, view,
                         [update]() { update(false); });
    }
    update(false);
}

// ---- Random-sample visuals (mirrors web SamplePreviewList / SamplePositionBar) ----

// Small coverage bar showing which part of a file (or which image bands) were sampled.
class SampleBarWidget : public QWidget {
public:
    QList<QPair<double, double>> segments; // (startFraction, widthFraction)
    explicit SampleBarWidget(QWidget *parent = nullptr) : QWidget(parent) { setFixedSize(96, 8); }

protected:
    void paintEvent(QPaintEvent *) override {
        QPainter painter(this);
        painter.setRenderHint(QPainter::Antialiasing);
        const double w = width();
        const double h = height();
        painter.setPen(QPen(QColor(QStringLiteral("#B9A8E8")), 0.75));
        painter.setBrush(QColor(QStringLiteral("#F3F0FB")));
        painter.drawRoundedRect(QRectF(0.5, 0.5, w - 1, h - 1), h / 2, h / 2);
        painter.setPen(Qt::NoPen);
        painter.setBrush(QColor(QStringLiteral("#0FB57F")));
        for (const auto &segment : segments) {
            const double widthPct = qBound(0.0, segment.second * 100.0, 100.0);
            const double displayPct = qMax(6.0, widthPct);
            const double leftPct = qMin(100.0 - displayPct, qBound(0.0, segment.first * 100.0, 100.0));
            const QRectF rect(leftPct / 100.0 * w + 1.0, 1.5, qMax(1.0, displayPct / 100.0 * w - 2.0),
                              h - 3.0);
            painter.drawRoundedRect(rect, (h - 3.0) / 2, (h - 3.0) / 2);
        }
    }
};

SampleBarWidget *makeSampleBar(QWidget *parent, const QList<QPair<double, double>> &segments,
                               const QString &tooltip) {
    auto *bar = new SampleBarWidget(parent);
    bar->segments = segments;
    bar->setToolTip(tooltip);
    return bar;
}

// (Brand mark rendering lives at global scope below — see hashwickMarkPixmap.)

// White silhouette of the Hashwick mark, tiled into hidden bands at low opacity.
// Straight (non-premultiplied) alpha: forcing white into a premultiplied image
// produces invalid data that renders as solid blobs and loses the mark's shape.
QPixmap hashwickMarkWatermark(int heightPx) {
    QPixmap source = hashwickMarkPixmap(heightPx);
    QImage image = source.toImage().convertToFormat(QImage::Format_ARGB32);
    for (int y = 0; y < image.height(); ++y) {
        QRgb *line = reinterpret_cast<QRgb *>(image.scanLine(y));
        for (int x = 0; x < image.width(); ++x) {
            const int alpha = qAlpha(line[x]);
            line[x] = qRgba(255, 255, 255, alpha);
        }
    }
    return QPixmap::fromImage(image);
}

double hashStringUnit(const QString &input) {
    quint32 hash = 2166136261u;
    for (const QChar ch : input) {
        hash ^= quint32(ch.unicode());
        hash *= 16777619u;
    }
    return double(hash) / double(UINT32_MAX);
}

struct RevealedBand {
    int bandIndex = 0;
    int y = 0;
    int height = 0;
    int srcY = 0;
    QPixmap pixmap;
};

// Compose the full-photo canvas: revealed bands at their true Y positions over a
// dark field, with watermark-marked empty gaps where bands stay hidden (web parity).
QPixmap composeBandedImage(int imageWidth, int imageHeight, const QString &groupKey,
                           const QList<RevealedBand> &bands) {
    const double scale =
        qMin(400.0 / qMax(1, imageWidth), 360.0 / qMax(1, imageHeight));
    const int canvasW = qMax(1, int(std::round(imageWidth * scale)));
    const int canvasH = qMax(1, int(std::round(imageHeight * scale)));
    QImage canvas(canvasW, canvasH, QImage::Format_ARGB32_Premultiplied);
    canvas.fill(QColor(QStringLiteral("#0c0e13")));
    QPainter painter(&canvas);

    QList<QPair<int, int>> spans;
    for (const auto &band : bands)
        spans.append({band.y, band.y + band.height});
    std::sort(spans.begin(), spans.end());
    QList<QPair<int, int>> gaps;
    int cursor = 0;
    for (const auto &span : spans) {
        if (span.first > cursor)
            gaps.append({cursor, span.first - cursor});
        cursor = qMax(cursor, span.second);
    }
    if (cursor < imageHeight)
        gaps.append({cursor, imageHeight - cursor});

    const double seed = hashStringUnit(
        QStringLiteral("%1:%2x%3").arg(groupKey, QString::number(imageWidth), QString::number(imageHeight)));
    for (int gapIndex = 0; gapIndex < gaps.size(); ++gapIndex) {
        const QRectF gapRect(0, gaps[gapIndex].first * scale, canvasW, gaps[gapIndex].second * scale);
        if (gapRect.height() < 2.0)
            continue;
        const int markH = qMax(18, int(qMin(gapRect.height() * 0.9, 56.0)));
        // Supersample 2x and downscale on draw so the mark's counters stay crisp.
        const QPixmap mark = hashwickMarkWatermark(markH * 2);
        double frac = seed + gapIndex * 0.61803398875;
        frac -= std::floor(frac);
        const int offsetPx = int(std::round(frac * 150.0));
        painter.save();
        painter.setClipRect(gapRect);
        painter.setOpacity(0.11);
        painter.setRenderHint(QPainter::SmoothPixmapTransform);
        for (double x = gapRect.left() - offsetPx - markH; x < gapRect.right(); x += markH + 16) {
            const QRectF dest(x, gapRect.center().y() - markH / 2.0, markH, markH);
            painter.drawPixmap(dest, mark, QRectF(0, 0, mark.width(), mark.height()));
        }
        painter.restore();
    }

    for (const auto &band : bands) {
        if (band.pixmap.isNull() || band.height <= 0)
            continue;
        const QRectF src(0, band.srcY, band.pixmap.width(), band.height);
        const QRectF dst(0, band.y * scale, canvasW, band.height * scale);
        painter.drawImage(dst, band.pixmap.toImage(), src);
    }
    painter.end();
    return QPixmap::fromImage(canvas);
}

// QString <-> rust::String boundary conversions for the CXX-Qt Backend API.
::rust::String rustString(const QString &value) {
    const QByteArray utf8 = value.toUtf8();
    return ::rust::String(utf8.constData(), std::size_t(utf8.size()));
}

QString fromRustString(const ::rust::String &value) {
    return QString::fromUtf8(value.data(), int(value.size()));
}

} // namespace

// Brand mark (brand/hashwick-mark-light.svg artwork), rendered at any pixel size.
static const char *kHashwickMarkSvg =
    "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\" fill=\"none\">"
    "<defs><linearGradient id=\"hw-mark-light-grad\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\">"
    "<stop offset=\"0\" stop-color=\"#6A35FF\"/><stop offset=\"1\" stop-color=\"#B23CFF\"/>"
    "</linearGradient></defs>"
    "<polygon points=\"10,15 24,9 24,22 37,22 37,28.23 24,33.8 24,56 10,56\" "
    "fill=\"url(#hw-mark-light-grad)\"/>"
    "<polygon points=\"54,49 40,55 40,42 27,42 27,35.77 40,30.2 40,8 54,8\" fill=\"#140A33\"/>"
    "</svg>";

QPixmap hashwickMarkPixmap(int size) {
    QSvgRenderer renderer(QString::fromUtf8(kHashwickMarkSvg).toUtf8());
    QPixmap pixmap(size, size);
    pixmap.fill(Qt::transparent);
    QPainter painter(&pixmap);
    renderer.render(&painter);
    painter.end();
    return pixmap;
}

QIcon hashwickAppIcon() {
    QIcon icon;
    for (const int size : {16, 32, 48, 64, 128, 256})
        icon.addPixmap(hashwickMarkPixmap(size), QIcon::Normal, QIcon::Off);
    return icon;
}

MainWindow::MainWindow(hashwick_qt::Backend *backend) : QMainWindow(), m_backend(backend) {
    setWindowTitle(QStringLiteral("Hashwick"));
    setWindowIcon(hashwickAppIcon());
    resize(1280, 840);
    setMinimumSize(960, 600);
    setStyleSheet(QStringLiteral(
        "QGroupBox { font-weight: bold; } "
        "QGroupBox::title { color: #5724E6; subcontrol-origin: margin; left: 8px; padding: 0 2px; } "
        "QMenu { background: #FFFFFF; border: 1px solid #D8D4E8; border-radius: 10px; padding: 4px; } "
        "QMenu::item { padding: 6px 12px; border-radius: 6px; color: #140A33; } "
        "QMenu::item:selected { background: #6A35FF; color: #FFFFFF; } "
        "QMenu::separator { height: 1px; background: #E4DEF5; margin: 4px 8px; } "
        "QPushButton:hover { border-color: #5724E6; } "
        "QPushButton:pressed { background: #EDE6FF; }"));

    // Menu bar.
    QMenuBar *menuBar = this->menuBar();
    QMenu *fileMenu = menuBar->addMenu(QStringLiteral("File"));
    QAction *importAction = fileMenu->addAction(QStringLiteral("Import Receipt..."));
    importAction->setShortcut(QKeySequence::StandardKey::Open);
    connect(importAction, &QAction::triggered, this, [this]() { importReceiptFlow(); });
    QAction *saveAction = fileMenu->addAction(QStringLiteral("Save Receipt..."));
    saveAction->setShortcut(QKeySequence(Qt::CTRL | Qt::Key_E));
    connect(saveAction, &QAction::triggered, this, [this]() { saveReceiptFlow(); });
    fileMenu->addSeparator();
    QAction *quitAction = fileMenu->addAction(QStringLiteral("Quit"));
    quitAction->setShortcut(QKeySequence::StandardKey::Quit);
    connect(quitAction, &QAction::triggered, this, [this]() { close(); });

    QMenu *storefrontMenu = menuBar->addMenu(QStringLiteral("Storefront"));
    QAction *refreshAction = storefrontMenu->addAction(QStringLiteral("Refresh"));
    refreshAction->setShortcut(QKeySequence::StandardKey::Refresh);
    connect(refreshAction, &QAction::triggered, this, [this]() { refreshCatalog(false); });
    QAction *connectBch =
        storefrontMenu->addAction(QStringLiteral("Connect to BCH (https://hashwick.org)"));
    connect(connectBch, &QAction::triggered, this,
            [this]() { connectToUrl(QStringLiteral("https://hashwick.org")); });
    QAction *connectKas =
        storefrontMenu->addAction(QStringLiteral("Connect to Kaspa (https://kas.hashwick.org)"));
    connect(connectKas, &QAction::triggered, this,
            [this]() { connectToUrl(QStringLiteral("https://kas.hashwick.org")); });

    QMenu *viewMenu = menuBar->addMenu(QStringLiteral("View"));
    const QStringList tabNames{QStringLiteral("Catalog"), QStringLiteral("Swaps"),
                               QStringLiteral("Vault")};
    for (int i = 0; i < tabNames.size(); ++i) {
        QAction *tabAction = viewMenu->addAction(tabNames[i]);
        tabAction->setShortcut(QKeySequence(Qt::CTRL | (Qt::Key_1 + i)));
        connect(tabAction, &QAction::triggered, this, [this, i]() {
            if (m_tabs)
                m_tabs->setCurrentIndex(i);
        });
    }

    QMenu *helpMenu = menuBar->addMenu(QStringLiteral("Help"));
    QAction *aboutAction = helpMenu->addAction(QStringLiteral("About Hashwick"));
    connect(aboutAction, &QAction::triggered, this, [this]() {
        // Mirrors the GTK client's About dialog: logo, name, version, comments,
        // website, copyright.
        QDialog dialog(this);
        dialog.setWindowTitle(QStringLiteral("About Hashwick"));
        dialog.setWindowIcon(hashwickAppIcon());
        auto *layout = new QVBoxLayout(&dialog);
        layout->setContentsMargins(28, 24, 28, 20);
        layout->setSpacing(10);

        auto *logoLabel = new QLabel(&dialog);
        logoLabel->setPixmap(hashwickMarkPixmap(96));
        logoLabel->setAlignment(Qt::AlignCenter);
        layout->addWidget(logoLabel, 0, Qt::AlignHCenter);

        auto *titleLabel = new QLabel(QStringLiteral("Hashwick"), &dialog);
        QFont titleFont = titleLabel->font();
        titleFont.setBold(true);
        titleFont.setPointSize(18);
        titleLabel->setFont(titleFont);
        titleLabel->setAlignment(Qt::AlignCenter);
        titleLabel->setStyleSheet(QStringLiteral("color: #140a33;"));
        layout->addWidget(titleLabel);

        auto *versionLabel =
            new QLabel(QStringLiteral("Version %1").arg(QGuiApplication::applicationVersion()), &dialog);
        versionLabel->setAlignment(Qt::AlignCenter);
        versionLabel->setStyleSheet(QStringLiteral("color: #6E6A85;"));
        layout->addWidget(versionLabel);

        auto *commentsLabel = new QLabel(
            QStringLiteral("Trust-minimized desktop client for verified digital goods. "
                           "Signatures, offers and proofs are verified locally; buyer keys "
                           "and receipts stay in your vault."),
            &dialog);
        commentsLabel->setWordWrap(true);
        commentsLabel->setAlignment(Qt::AlignCenter);
        layout->addWidget(commentsLabel);

        auto *websiteLabel = new QLabel(
            QStringLiteral("<a href=\"https://hashwick.org\">hashwick.org</a>"), &dialog);
        websiteLabel->setOpenExternalLinks(true);
        websiteLabel->setAlignment(Qt::AlignCenter);
        layout->addWidget(websiteLabel);

        auto *closeButton = new QPushButton(QStringLiteral("Close"), &dialog);
        connect(closeButton, &QPushButton::clicked, &dialog, &QDialog::accept);
        layout->addWidget(closeButton, 0, Qt::AlignHCenter);

        dialog.setFixedWidth(420);
        dialog.exec();
    });

    // Central layout: toolbar, tabs, status bar.
    auto *central = new QWidget(this);
    auto *root = new QVBoxLayout(central);
    root->setContentsMargins(0, 0, 0, 0);
    root->setSpacing(0);
    root->addWidget(buildToolbar());

    m_tabs = new QTabWidget(central);
    m_tabs->addTab(buildCatalogPage(), QStringLiteral("Catalog"));
    m_tabs->addTab(buildSwapsPage(), QStringLiteral("Swaps"));
    m_tabs->addTab(buildVaultPage(), QStringLiteral("Vault"));
    root->addWidget(m_tabs, 1);
    root->addWidget(buildStatusBar());
    setCentralWidget(central);

    // Backend signal wiring. The Rust signals carry ::rust::String payloads; the
    // previous SIGNAL/SLOT string connects declared QString parameters and silently
    // failed (meta-object signatures must match exactly). Functor connects against
    // the generated Backend class are compile-checked instead; payloads are
    // converted to QString for the existing slots.
    connect(m_backend, &hashwick_qt::Backend::status_changed, this,
            [this](::rust::String message, ::rust::String kind) {
                onStatusChanged(fromRustString(message), fromRustString(kind));
            });
    connect(m_backend, &hashwick_qt::Backend::busy_changed, this, &MainWindow::onBusyChanged);
    connect(m_backend, &hashwick_qt::Backend::connection_changed, this,
            [this](::rust::String json) { onConnectionChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::listings_changed, this,
            [this](::rust::String json) { onListingsChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::inspector_changed, this,
            [this](::rust::String json) { onInspectorChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::swaps_changed, this,
            [this](::rust::String json) { onSwapsChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::swap_inspector_changed, this,
            [this](::rust::String json) { onSwapInspectorChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::vault_changed, this,
            [this](::rust::String json) { onVaultChanged(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::purchase_started, this,
            [this](::rust::String requestId) { onPurchaseStarted(fromRustString(requestId)); });
    connect(m_backend, &hashwick_qt::Backend::qr_changed, this,
            [this](::std::int32_t width, ::std::int32_t height, ::rust::String data) {
                onQrChanged(int(width), int(height), fromRustString(data));
            });
    connect(m_backend, &hashwick_qt::Backend::passphrase_required, this,
            [this](::rust::String path) { onPassphraseRequired(fromRustString(path)); });
    connect(m_backend, &hashwick_qt::Backend::file_open_requested, this,
            [this](::rust::String path) { onFileOpenRequested(fromRustString(path)); });
    connect(m_backend, &hashwick_qt::Backend::download_ready, this,
            [this](::rust::String json) { onDownloadReady(fromRustString(json)); });
    connect(m_backend, &hashwick_qt::Backend::download_progress, this,
            [this](::rust::String json) { onDownloadProgress(fromRustString(json)); });

    // Auto-poll the selected swap while the Swaps tab is visible (GTK polls every 5s).
    m_syncTimer = new QTimer(this);
    m_syncTimer->setInterval(5000);
    connect(m_syncTimer, &QTimer::timeout, this, [this]() {
        if (m_tabs && m_tabs->currentIndex() == 1 && !m_selectedSwapId.isEmpty() && !m_swapTerminal) {
            m_backend->sync_swap(rustString(m_selectedSwapId));
        }
    });
    m_syncTimer->start();

    // Kick off initial vault/catalog state and the first connection.
    m_backend->initialize();
}


void MainWindow::onStatusChanged(const QString &message, const QString &kind) {
    setStatus(message, kind);
}

void MainWindow::onBusyChanged(int activeJobs) {
    m_statusBusy->setVisible(activeJobs > 0);
}

void MainWindow::onConnectionChanged(const QString &json) {
    m_connection = parseObject(json);
    const bool connected = boolean(m_connection, "connected");
    m_currentUrl = connected ? str(m_connection, "url") : QString{};
    // The URL bar always shows the connected storefront (e.g. the default
    // hashwick.org auto-connect at startup leaves the entry untouched otherwise).
    if (connected && m_urlEdit && !m_currentUrl.isEmpty()) {
        const QSignalBlocker blocker(m_urlEdit);
        m_urlEdit->setText(m_currentUrl);
    }
    m_statusHost->setText(connected ? str(m_connection, "host") : QStringLiteral("Not connected"));
    m_statusChain->setText(connected ? str(m_connection, "chain_network")
                                     : QStringLiteral("No chain"));
    m_statusHelper->setText(connected ? QStringLiteral("Chain Helper: Ready")
                                      : QStringLiteral("Chain Helper: Unknown"));
    m_statusHelper->setStyleSheet(
        QStringLiteral("color: %1;").arg(connected ? QLatin1String(kOkColor)
                                                   : QLatin1String(kBadColor)));
    rebuildVaultTab();
}

void MainWindow::onListingsChanged(const QString &json) {
    m_listings = parseObject(json);
    rebuildCatalogTable(m_listings);
}

void MainWindow::onInspectorChanged(const QString &json) {
    m_inspector = parseObject(json);
    rebuildCatalogInspector(m_inspector);
}

void MainWindow::onSwapsChanged(const QString &json) {
    rebuildSwapsTable(parseObject(json));
}

void MainWindow::onSwapInspectorChanged(const QString &json) {
    m_swapInspectorJson = parseObject(json);
    rebuildSwapInspector(m_swapInspectorJson);
}

void MainWindow::onVaultChanged(const QString &json) {
    m_vault = parseObject(json);
    const qint64 swaps = m_vault.value(QStringLiteral("swaps_count")).toVariant().toLongLong();
    m_statusVault->setText(QStringLiteral("Vault: %1 swaps").arg(swaps));
    rebuildVaultTab();
    rebuildStorefrontsMenu();
}

void MainWindow::onPurchaseStarted(const QString &requestId) {
    m_selectedSwapId = requestId;
    if (m_tabs)
        m_tabs->setCurrentIndex(1);
    m_backend->select_swap(rustString(requestId));
}

void MainWindow::onQrChanged(int width, int height, const QString &rgbaBase64) {
    if (!m_qrLabel)
        return;
    const QByteArray raw = QByteArray::fromBase64(rgbaBase64.toLatin1());
    if (raw.isEmpty() || width <= 0 || height <= 0)
        return;
    const QImage image(reinterpret_cast<const uchar *>(raw.constData()), width, height,
                       QImage::Format_RGBA8888);
    if (image.isNull())
        return;
    const QPixmap pixmap =
        QPixmap::fromImage(image).scaled(184, 184, Qt::KeepAspectRatio, Qt::FastTransformation);
    m_qrLabel->setPixmap(pixmap);
    m_qrLabel->setFixedSize(pixmap.size());
}

void MainWindow::onPassphraseRequired(const QString &path) {
    bool ok = false;
    const QString passphrase = QInputDialog::getText(
        this, QStringLiteral("Receipt passphrase"),
        QStringLiteral("This receipt is passphrase-protected. Enter its passphrase:"),
        QLineEdit::Password, QString{}, &ok);
    if (ok) {
        m_backend->import_receipt(rustString(path), rustString(passphrase));
    }
}

void MainWindow::onFileOpenRequested(const QString &path) {
    QDesktopServices::openUrl(QUrl::fromLocalFile(path));
}

void MainWindow::onDownloadReady(const QString &json) {
    // Decryption finished into a staging dir: prompt for the final destination —
    // a Save File dialog for a single output, a Save Archive (.zip) dialog for many.
    const QJsonObject payload = parseObject(json);
    const QString stagingDir = str(payload, "staging_dir");
    const QJsonArray outputs = payload.value(QStringLiteral("outputs")).toArray();
    if (stagingDir.isEmpty() || outputs.isEmpty()) {
        if (!stagingDir.isEmpty())
            m_backend->cancel_download(rustString(stagingDir));
        return;
    }
    const QString downloads = QStandardPaths::writableLocation(QStandardPaths::DownloadLocation);
    const QString baseDir = downloads.isEmpty() ? QStringLiteral(".") : downloads;
    if (outputs.size() == 1) {
        const QString filename = str(outputs.at(0).toObject(), "filename");
        const QString chosen = QFileDialog::getSaveFileName(
            this, QStringLiteral("Save File"), baseDir + QStringLiteral("/") + filename);
        if (chosen.isEmpty())
            m_backend->cancel_download(rustString(stagingDir));
        else
            m_backend->save_download_file(rustString(stagingDir), rustString(filename),
                                          rustString(chosen));
        return;
    }
    const QString suggested =
        sanitizeComponent(str(payload, "listing_id")) + QStringLiteral(".zip");
    const QString chosen = QFileDialog::getSaveFileName(
        this, QStringLiteral("Save Archive"), baseDir + QStringLiteral("/") + suggested,
        QStringLiteral("Zip Archive (*.zip)"));
    if (chosen.isEmpty())
        m_backend->cancel_download(rustString(stagingDir));
    else
        m_backend->save_download_zip(rustString(stagingDir), rustString(chosen));
}

void MainWindow::onDownloadProgress(const QString &json) {
    if (!m_downloadBar)
        return;
    const QJsonObject payload = parseObject(json);
    if (payload.value(QStringLiteral("done")).toBool(false)) {
        m_downloadBar->setValue(0);
        m_downloadBar->setVisible(false);
        return;
    }
    const double fraction = payload.value(QStringLiteral("fraction")).toDouble(0.0);
    m_downloadBar->setValue(int(std::round(qBound(0.0, fraction, 1.0) * 100.0)));
    m_downloadBar->setVisible(true);
}


void MainWindow::setStatus(const QString &message, const QString &kind) {
    if (!m_statusMessage)
        return;
    m_statusMessage->setText(message);
    m_statusMessage->setToolTip(message);
    const char *color = kind == QLatin1String("ok")      ? kOkColor
                        : kind == QLatin1String("warn")  ? kWarnColor
                        : kind == QLatin1String("bad")   ? kBadColor
                                                         : nullptr;
    m_statusMessage->setStyleSheet(color ? QStringLiteral("color: %1;").arg(QLatin1String(color))
                                         : QString{});
}

QWidget *MainWindow::buildToolbar() {
    auto *bar = new QWidget(this);
    bar->setStyleSheet(QStringLiteral("background: #F7F6FB; border-bottom: 1px solid #D8D4E8;"));
    auto *layout = new QHBoxLayout(bar);
    layout->setContentsMargins(10, 9, 10, 9);
    layout->setSpacing(9);

    auto *logoLabel = new QLabel(bar);
    logoLabel->setPixmap(hashwickMarkPixmap(34));
    logoLabel->setFixedSize(34, 34);
    logoLabel->setStyleSheet(QStringLiteral("background: transparent; border: none;"));
    layout->addWidget(logoLabel);

    auto *brand = makeLabel(QStringLiteral("hashwick"));
    QFont brandFont = brand->font();
    brandFont.setBold(true);
    brandFont.setPointSize(14);
    brand->setFont(brandFont);
    brand->setStyleSheet(QStringLiteral("color: #140a33; border: none; background: transparent;"));
    layout->addWidget(brand);

    m_urlEdit = new QLineEdit(bar);
    m_urlEdit->setPlaceholderText(QStringLiteral("Storefront URL (https://hashwick.org)"));
    layout->addWidget(m_urlEdit, 1);
    connect(m_urlEdit, &QLineEdit::returnPressed, this,
            [this]() { connectToUrl(m_urlEdit->text()); });

    auto *connectButton = makeButton(QStringLiteral("Connect"), bar);
    connect(connectButton, &QPushButton::clicked, this,
            [this]() { connectToUrl(m_urlEdit->text()); });
    layout->addWidget(connectButton);

    m_storefrontsMenu = new QMenu(bar);
    m_storefrontsButton = makeButton(QStringLiteral("Storefronts"), bar);
    m_storefrontsButton->setToolTip(QStringLiteral("Fill in a known storefront URL"));
    // Popup manually (instead of setMenu) so the menu is right-aligned under the
    // button and clamped inside the screen — at the window's right edge in
    // fullscreen the default popup can run off-screen.
    connect(m_storefrontsButton, &QPushButton::clicked, this, [this]() {
        if (!m_storefrontsMenu || !m_storefrontsButton)
            return;
        m_storefrontsMenu->adjustSize();
        const QSize menuSize = m_storefrontsMenu->sizeHint();
        const QPoint buttonPos =
            m_storefrontsButton->mapToGlobal(QPoint(0, m_storefrontsButton->height()));
        QPoint pos = buttonPos;
        const QScreen *screen = QGuiApplication::screenAt(buttonPos);
        if (!screen)
            screen = QGuiApplication::primaryScreen();
        if (screen) {
            const QRect avail = screen->availableGeometry();
            const int rightAlignedX = pos.x() + m_storefrontsButton->width() - menuSize.width();
            pos.setX(qBound(avail.left(), rightAlignedX,
                            qMax(avail.left(), avail.right() - menuSize.width())));
            pos.setY(qMin(pos.y(), qMax(avail.top(), avail.bottom() - menuSize.height())));
        }
        m_storefrontsMenu->popup(pos);
    });
    layout->addWidget(m_storefrontsButton);
    rebuildStorefrontsMenu();
    return bar;
}

void MainWindow::rebuildStorefrontsMenu() {
    if (!m_storefrontsMenu)
        return;
    m_storefrontsMenu->clear();
    const auto addPreset = [this](const QString &label, const QString &url) {
        QAction *action = m_storefrontsMenu->addAction(label);
        connect(action, &QAction::triggered, this, [this, url]() {
            m_urlEdit->setText(url);
            m_urlEdit->setFocus();
        });
    };
    addPreset(QStringLiteral("hashwick.org (BCH)"), QStringLiteral("https://hashwick.org"));
    addPreset(QStringLiteral("kas.hashwick.org (Kaspa)"), QStringLiteral("https://kas.hashwick.org"));
    const QJsonArray saved = m_vault.value(QStringLiteral("saved_storefronts")).toArray();
    if (!saved.isEmpty())
        m_storefrontsMenu->addSeparator();
    for (const QJsonValue &value : saved) {
        const QString url = value.toString();
        if (!url.isEmpty())
            addPreset(url, url);
    }
}

void MainWindow::connectToUrl(const QString &url) {
    const QString trimmed = url.trimmed();
    if (trimmed.isEmpty()) {
        setStatus(QStringLiteral("Storefront URL cannot be empty"), QStringLiteral("bad"));
        return;
    }
    if (m_urlEdit && m_urlEdit->text() != trimmed)
        m_urlEdit->setText(trimmed);
    m_backend->connect_storefront(rustString(trimmed));
}

QWidget *MainWindow::buildStatusBar() {
    auto *bar = new QWidget(this);
    bar->setStyleSheet(QStringLiteral("background: #F7F6FB; border-top: 1px solid #D8D4E8;"));
    auto *layout = new QHBoxLayout(bar);
    layout->setContentsMargins(8, 2, 8, 2);
    layout->setSpacing(6);
    const auto stripLabel = [&layout](const QString &tooltip) {
        auto *label = makeLabel(QString{});
        label->setStyleSheet(QStringLiteral("color: #6E6A85;"));
        label->setToolTip(tooltip);
        layout->addWidget(label);
        auto *sep = new QFrame();
        sep->setFrameShape(QFrame::VLine);
        layout->insertWidget(layout->count() - 1, sep);
        return label;
    };
    m_statusHost = stripLabel(QStringLiteral("Storefront currently connected"));
    m_statusChain = stripLabel(QStringLiteral("Chain and network of the connected storefront"));
    m_statusHelper = stripLabel(QStringLiteral("Storefront chain helper capability"));
    m_statusVault = stripLabel(QStringLiteral("Swaps saved in the local vault"));
    m_statusHost->setText(QStringLiteral("Not connected"));
    m_statusChain->setText(QStringLiteral("No chain"));
    m_statusHelper->setText(QStringLiteral("Chain Helper: Unknown"));

    m_statusMessage = makeLabel(QString{});
    m_statusMessage->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Preferred);
    layout->addWidget(m_statusMessage, 1);

    m_statusBusy = makeLabel(QStringLiteral("Working…"));
    m_statusBusy->setStyleSheet(QStringLiteral("color: #5724E6;"));
    m_statusBusy->setVisible(false);
    layout->addWidget(m_statusBusy);

    m_downloadBar = new QProgressBar(bar);
    m_downloadBar->setRange(0, 100);
    m_downloadBar->setValue(0);
    m_downloadBar->setFixedWidth(180);
    m_downloadBar->setToolTip(QStringLiteral("Download and decryption progress"));
    m_downloadBar->setVisible(false);
    layout->addWidget(m_downloadBar);
    return bar;
}

void MainWindow::refreshCatalog(bool resetOffset) {
    m_backend->refresh_listings(resetOffset, rustString(m_searchEdit->text()), m_categoryCombo->currentIndex(), m_sortCombo->currentIndex());
}

QWidget *MainWindow::buildCatalogPage() {
    auto *page = new QWidget(this);
    auto *root = new QVBoxLayout(page);
    root->setContentsMargins(8, 6, 8, 4);
    root->setSpacing(6);

    // Filter / sort bar.
    auto *bar = new QHBoxLayout();
    bar->addWidget(makeLabel(QStringLiteral("Search")));
    m_searchEdit = new QLineEdit(page);
    m_searchEdit->setPlaceholderText(QStringLiteral("title, creator, format..."));
    m_searchEdit->setMinimumWidth(200);
    connect(m_searchEdit, &QLineEdit::returnPressed, this,
            [this]() { refreshCatalog(true); });
    bar->addWidget(m_searchEdit);
    bar->addWidget(makeLabel(QStringLiteral("Sort")));
    m_sortCombo = new QComboBox(page);
    m_sortCombo->addItems({QStringLiteral("Default"), QStringLiteral("Newest"),
                           QStringLiteral("Price Asc"), QStringLiteral("Price Desc")});
    connect(m_sortCombo, &QComboBox::currentIndexChanged, this,
            [this](int) { refreshCatalog(true); });
    bar->addWidget(m_sortCombo);
    bar->addWidget(makeLabel(QStringLiteral("Category")));
    m_categoryCombo = new QComboBox(page);
    m_categoryCombo->addItems({QStringLiteral("All"), QStringLiteral("Music"),
                               QStringLiteral("Books & Zines"), QStringLiteral("Software"),
                               QStringLiteral("Datasets"), QStringLiteral("Audio & Samples"),
                               QStringLiteral("Video"), QStringLiteral("Other")});
    connect(m_categoryCombo, &QComboBox::currentIndexChanged, this,
            [this](int) { refreshCatalog(true); });
    bar->addWidget(m_categoryCombo);
    auto *refreshButton = makeButton(QStringLiteral("Refresh"), page);
    connect(refreshButton, &QPushButton::clicked, this, [this]() { refreshCatalog(false); });
    bar->addWidget(refreshButton);
    bar->addStretch(1);
    root->addLayout(bar);

    // Split: table (fixed 785px floor) + inspector (scrolls internally).
    auto *splitter = new QSplitter(Qt::Horizontal, page);
    splitter->setChildrenCollapsible(false);

    auto *tableContainer = new QWidget(splitter);
    auto *tableLayout = new QVBoxLayout(tableContainer);
    tableLayout->setContentsMargins(0, 0, 0, 0);
    m_catalogModel = new QStandardItemModel(this);
    m_catalogView = makeTable(m_catalogModel,
                              {QStringLiteral("Title"), QStringLiteral("Price"),
                               QStringLiteral("Creator"), QStringLiteral("Status"),
                               QStringLiteral("Mode")},
                              {355, 100, 170, 75, 85});
    tableLayout->addWidget(m_catalogView, 1);
    splitter->addWidget(tableContainer);
    connect(m_catalogView->selectionModel(), &QItemSelectionModel::currentChanged, this,
            [this](const QModelIndex &index, const QModelIndex &) {
                if (!index.isValid())
                    return;
                const QString id =
                    m_catalogModel->item(index.row(), 0)->data(Qt::UserRole).toString();
                if (id.isEmpty() || id == m_selectedListingId)
                    return;
                m_selectedListingId = id;
                m_backend->select_listing(rustString(id));
            });

    splitter->addWidget(scrollableInspector(m_catalogInspector, m_catalogInspectorLayout));
    splitter->setStretchFactor(1, 1);
    splitter->setSizes({795, 485});
    attachTableToSplitter(splitter, tableContainer, m_catalogView);
    root->addWidget(splitter, 1);

    // Pagination bar.
    auto *pager = new QHBoxLayout();
    m_prevPageButton = makeButton(QStringLiteral("Prev"), page);
    connect(m_prevPageButton, &QPushButton::clicked, this, [this]() { m_backend->prev_page(); });
    pager->addWidget(m_prevPageButton);
    m_pageInfo = hintLabel(QStringLiteral("Connect to a storefront to browse listings."), page);
    pager->addWidget(m_pageInfo);
    m_nextPageButton = makeButton(QStringLiteral("Next"), page);
    connect(m_nextPageButton, &QPushButton::clicked, this, [this]() { m_backend->next_page(); });
    pager->addWidget(m_nextPageButton);
    pager->addStretch(1);
    root->addLayout(pager);

    rebuildCatalogTable(m_listings);
    rebuildCatalogInspector(m_inspector);
    return page;
}

void MainWindow::rebuildCatalogTable(const QJsonObject &payload) {
    if (!m_catalogModel)
        return;
    const QSignalBlocker blocker(m_catalogView->selectionModel());
    m_catalogModel->removeRows(0, m_catalogModel->rowCount());
    const QJsonArray rows = payload.value(QStringLiteral("rows")).toArray();
    int selectedRow = -1;
    for (int r = 0; r < rows.size(); ++r) {
        const QJsonObject row = rows[r].toObject();
        auto *title = makeItem(str(row, "title"));
        title->setData(str(row, "listing_id"), Qt::UserRole);
        auto *price = makeItem(str(row, "price"));
        price->setToolTip(str(row, "price_detail"));
        QFont mono = price->font();
        mono.setFamily(QStringLiteral("monospace"));
        price->setFont(mono);
        auto *status = makeItem(str(row, "status"));
        const QString statusClass = str(row, "status_class");
        const char *color = statusClass == QLatin1String("ok")      ? kOkColor
                            : statusClass == QLatin1String("warn")  ? kWarnColor
                            : statusClass == QLatin1String("bad")   ? kBadColor
                                                                    : nullptr;
        if (color)
            status->setForeground(QColor(QLatin1String(color)));
        m_catalogModel->appendRow({title, price, makeItem(str(row, "creator")), status,
                                   makeItem(str(row, "mode"))});
        if (str(row, "listing_id") == m_selectedListingId)
            selectedRow = r;
    }
    if (selectedRow >= 0) {
        const QModelIndex index = m_catalogModel->index(selectedRow, 0);
        m_catalogView->selectionModel()->setCurrentIndex(
            index, QItemSelectionModel::ClearAndSelect | QItemSelectionModel::Rows);
    }
    if (m_pageInfo)
        m_pageInfo->setText(str(payload, "page_info"));
    const bool present = boolean(payload, "present");
    const bool hasMore = boolean(payload, "has_more");
    const qint64 offset = payload.value(QStringLiteral("offset")).toVariant().toLongLong();
    if (m_prevPageButton)
        m_prevPageButton->setEnabled(present && offset > 0);
    if (m_nextPageButton)
        m_nextPageButton->setEnabled(present && hasMore);
}

void MainWindow::rebuildCatalogInspector(const QJsonObject &payload) {
    if (!m_catalogInspectorLayout)
        return;
    // Preserve purchase-form values across rebuilds.
    if (m_quantitySpin)
        m_quantity = m_quantitySpin->value();
    if (m_pwywEdit)
        m_pwyw = m_pwywEdit->text();
    if (m_changeEdit)
        m_changeAddress = m_changeEdit->text();
    const int keepScroll = -1; // scroll position is kept by QScrollArea naturally
    Q_UNUSED(keepScroll);
    m_quantitySpin = nullptr;
    m_pwywEdit = nullptr;
    m_changeEdit = nullptr;
    m_modeCombo = nullptr;
    m_totalLabel = nullptr;

    // Clear everything except the trailing stretch.
    clearLayoutKeepLast(m_catalogInspectorLayout);
    QBoxLayout *parent = m_catalogInspectorLayout;

    if (!boolean(payload, "present")) {
        parent->insertWidget(0, hintLabel(str(payload, "hint")));
        return;
    }

    m_priceSats = payload.value(QStringLiteral("price_sats")).toVariant().toLongLong();
    m_perCoin = payload.value(QStringLiteral("per_coin")).toVariant().toLongLong();
    m_chainLabel = str(payload, "chain_label");
    m_minorLabel = str(payload, "minor_label");
    const QString listingId = str(payload, "listing_id");

    // Header.
    auto *headerRow = new QHBoxLayout();
    auto *title = makeLabel(str(payload, "title"));
    QFont titleFont = title->font();
    titleFont.setBold(true);
    titleFont.setPointSize(13);
    title->setFont(titleFont);
    title->setWordWrap(true);
    headerRow->addWidget(title, 1);
    const bool signatureOk = boolean(payload, "signature_verified");
    headerRow->addWidget(pillLabel(signatureOk ? QStringLiteral("ML-DSA-65 verified")
                                               : QStringLiteral("Bad signature"),
                                   signatureOk ? QStringLiteral("ok") : QStringLiteral("bad")));
    parent->insertLayout(0, headerRow);
    int pos = 1;
    if (!str(payload, "subtitle").isEmpty())
        parent->insertWidget(pos++, hintLabel(str(payload, "subtitle")));
    auto *byline = new QHBoxLayout();
    auto *bylineLabel = makeLabel(breakable(QStringLiteral("by %1").arg(str(payload, "creator_name"))));
    bylineLabel->setWordWrap(true);
    bylineLabel->setMinimumWidth(0);
    byline->addWidget(bylineLabel, 1);
    if (!str(payload, "verified_domain").isEmpty())
        byline->addWidget(pillLabel(str(payload, "verified_domain"), QStringLiteral("ok")));
    parent->insertLayout(pos++, byline);
    if (!str(payload, "description").isEmpty()) {
        auto *desc = makeLabel(breakable(str(payload, "description")));
        desc->setWordWrap(true);
        parent->insertWidget(pos++, desc);
    }

    // Overview.
    {
        auto *group = makeSection(QStringLiteral("Overview"), parent);
        parent->removeWidget(group);
        parent->insertWidget(pos++, group);
        QBoxLayout *box = sectionLayout(group);
        const bool free = boolean(payload, "free");
        addKvRow(box, QStringLiteral("Price"),
                 free ? QStringLiteral("Free") : str(payload, "price_detail"), false, true);
        addKvRow(box, QStringLiteral("Creator"), str(payload, "creator_name"));
        addKvRow(box, QStringLiteral("Creator ID"), str(payload, "creator_id"), true, true);
        addKvRow(box, QStringLiteral("Category"), str(payload, "category"));
        addKvRow(box, QStringLiteral("Fulfillment"), str(payload, "fulfillment"));
        if (!str(payload, "format_summary").isEmpty())
            addKvRow(box, QStringLiteral("Format"), str(payload, "format_summary"));
        addKvRow(box, QStringLiteral("Archive"), str(payload, "archive_detail"), true, true);
    }

    // Files.
    {
        const QJsonArray files = payload.value(QStringLiteral("files")).toArray();
        if (!files.isEmpty()) {
            auto *group = makeSection(QStringLiteral("Files"), parent);
            parent->removeWidget(group);
            parent->insertWidget(pos++, group);
            QBoxLayout *box = sectionLayout(group);
            for (const QJsonValue &value : files) {
                const QJsonObject file = value.toObject();
                addKvRow(box, str(file, "name"), str(file, "detail"));
            }
        }
    }

    // Verification.
    {
        auto *group = makeSection(QStringLiteral("Verification"), parent);
        parent->removeWidget(group);
        parent->insertWidget(pos++, group);
        QBoxLayout *box = sectionLayout(group);
        auto *sigRow = new QHBoxLayout();
        sigRow->addWidget(makeLabel(QStringLiteral("ML-DSA-65 signature")), 1);
        sigRow->addWidget(pillLabel(signatureOk ? QStringLiteral("verified locally")
                                                : QStringLiteral("Failed"),
                                    signatureOk ? QStringLiteral("ok") : QStringLiteral("bad")));
        box->addLayout(sigRow);
        auto *profileRow = new QHBoxLayout();
        profileRow->addWidget(makeLabel(QStringLiteral("Creator profile")), 1);
        if (payload.contains(QStringLiteral("profile_verified")) &&
            !payload.value(QStringLiteral("profile_verified")).isNull()) {
            const bool profileOk = payload.value(QStringLiteral("profile_verified")).toBool();
            profileRow->addWidget(pillLabel(profileOk ? QStringLiteral("verified locally")
                                                      : QStringLiteral("Tampered"),
                                            profileOk ? QStringLiteral("ok") : QStringLiteral("bad")));
        } else {
            profileRow->addWidget(hintLabel(QStringLiteral("not provided")));
        }
        box->addLayout(profileRow);

        const QString pinState = str(payload, "pin_state");
        if (pinState == QLatin1String("matched")) {
            box->addWidget(pillLabel(QStringLiteral("Pinned: key matches"), QStringLiteral("ok")));
        } else if (pinState == QLatin1String("not_pinned")) {
            box->addWidget(hintLabel(QStringLiteral(
                "Not pinned. Pinning alerts you if this creator's key changes.")));
        } else if (pinState == QLatin1String("mismatch")) {
            box->addWidget(pillLabel(QStringLiteral("Warning: creator key changed since it was pinned"),
                                     QStringLiteral("bad")));
            addKvRow(box, QStringLiteral("Pinned SHA-256"), str(payload, "pin_pinned_sha256"), true, true);
            addKvRow(box, QStringLiteral("Current SHA-256"), str(payload, "pin_actual_sha256"), true, true);
        }
        const QString pinLabel = str(payload, "pin_button_label");
        if (!pinLabel.isEmpty()) {
            auto *pinButton = makeButton(pinLabel, group);
            const QString creatorId = str(payload, "creator_id");
            connect(pinButton, &QPushButton::clicked, this, [this, creatorId]() {
                m_backend->pin_creator(rustString(creatorId));
            });
            box->addWidget(pinButton);
        }
        if (!str(payload, "verification_error").isEmpty())
            box->addWidget(coloredLabel(str(payload, "verification_error"), QStringLiteral("bad")));
        addKvRow(box, QStringLiteral("Listing ID"), listingId, true, true);
        addKvRow(box, QStringLiteral("Ciphertext SHA-256"), str(payload, "archive_sha256"), true, true);
        addKvRow(box, QStringLiteral("h_master commitment"), str(payload, "master_key_commitment"), true, true);
    }

    // Random Samples.
    const QJsonObject samples = payload.value(QStringLiteral("samples")).toObject();
    if (boolean(samples, "enabled")) {
        auto *group = makeSection(QStringLiteral("Random Samples"), parent);
        parent->removeWidget(group);
        parent->insertWidget(pos++, group);
        QBoxLayout *box = sectionLayout(group);
        const QString state = str(samples, "state");
        if (state == QLatin1String("invalid")) {
            box->addWidget(coloredLabel(str(samples, "note"), QStringLiteral("warn")));
        } else {
            addKvRow(box, QStringLiteral("Samples"),
                     QStringLiteral("%1 from %2")
                         .arg(samples.value(QStringLiteral("sample_count")).toVariant().toString(),
                              str(samples, "scope")));
            if (!str(samples, "excluded").isEmpty())
                addKvRow(box, QStringLiteral("Excluded"), str(samples, "excluded"));
            if (state == QLatin1String("verified")) {
                box->addWidget(coloredLabel(QStringLiteral("All sample checks passed locally."),
                                            QStringLiteral("ok")));
                if (!str(samples, "anchor_text").isEmpty())
                    addKvRow(box, QStringLiteral("Anchor block"), str(samples, "anchor_text"), false, true);
                const QJsonArray entries = samples.value(QStringLiteral("verified_samples")).toArray();
                // Group image strips by photo (web parity): one card per photo with
                // revealed bands at their true heights and watermarked empty gaps;
                // everything else renders as a single-sample card.
                struct DisplayEntry {
                    bool isGroup = false;
                    QJsonObject sample;
                    QList<QJsonObject> strips;
                };
                QList<DisplayEntry> displayEntries;
                QMap<QString, int> groupIndexByKey;
                for (const QJsonValue &value : entries) {
                    const QJsonObject sample = value.toObject();
                    const QJsonObject layout = sample.value(QStringLiteral("image_layout")).toObject();
                    const bool groupedImage =
                        str(sample, "preview_kind") == QLatin1String("image")
                        && !str(sample, "preview_image_path").isEmpty() && !layout.isEmpty()
                        && !str(layout, "group_key").isEmpty();
                    if (groupedImage) {
                        const QString key = str(layout, "group_key");
                        const auto it = groupIndexByKey.find(key);
                        if (it == groupIndexByKey.end()) {
                            groupIndexByKey[key] = displayEntries.size();
                            displayEntries.append(DisplayEntry{true, sample, {sample}});
                        } else {
                            displayEntries[it.value()].strips.append(sample);
                        }
                    } else {
                        displayEntries.append(DisplayEntry{false, sample, {}});
                    }
                }
                for (const auto &entry : displayEntries) {
                    if (entry.isGroup) {
                        const QJsonObject layout =
                            entry.sample.value(QStringLiteral("image_layout")).toObject();
                        const int imageWidth = layout.value(QStringLiteral("width")).toInt();
                        const int imageHeight = layout.value(QStringLiteral("height")).toInt();
                        const int totalBands = layout.value(QStringLiteral("total_bands")).toInt();
                        QString displayTitle = str(entry.sample, "title_primary");
                        if (displayTitle.isEmpty())
                            displayTitle = str(entry.sample, "title");
                        auto *blockGroup = new QGroupBox(displayTitle, group);
                        auto *block = new QVBoxLayout(blockGroup);
                        block->setContentsMargins(8, 8, 8, 8);

                        QList<RevealedBand> revealed;
                        QSet<int> revealedIndices;
                        for (const QJsonObject &strip : entry.strips) {
                            const QPixmap stripPixmap(str(strip, "preview_image_path"));
                            const QJsonArray stripBands =
                                strip.value(QStringLiteral("image_layout"))
                                    .toObject()
                                    .value(QStringLiteral("bands"))
                                    .toArray();
                            for (const QJsonValue &bandValue : stripBands) {
                                const QJsonObject band = bandValue.toObject();
                                RevealedBand revealedBand;
                                revealedBand.bandIndex = band.value(QStringLiteral("band_index")).toInt();
                                revealedBand.y = band.value(QStringLiteral("y")).toInt();
                                revealedBand.height = band.value(QStringLiteral("height")).toInt();
                                revealedBand.srcY = band.value(QStringLiteral("src_y")).toInt();
                                revealedBand.pixmap = stripPixmap;
                                revealed.append(revealedBand);
                                revealedIndices.insert(revealedBand.bandIndex);
                            }
                        }
                        if (totalBands > 0 && imageWidth > 0 && imageHeight > 0 && !revealed.isEmpty()) {
                            QList<int> sortedIndices(revealedIndices.begin(), revealedIndices.end());
                            std::sort(sortedIndices.begin(), sortedIndices.end());
                            QList<QPair<double, double>> segments;
                            for (const int bandIndex : sortedIndices)
                                segments.append({double(bandIndex) / totalBands, 1.0 / totalBands});
                            const QString barTooltip =
                                QStringLiteral("%1 of %2 bands · %3 × %4")
                                    .arg(sortedIndices.size())
                                    .arg(totalBands)
                                    .arg(imageWidth)
                                    .arg(imageHeight);
                            auto *headerRow = new QHBoxLayout();
                            headerRow->addStretch(1);
                            headerRow->addWidget(makeSampleBar(blockGroup, segments, barTooltip));
                            block->addLayout(headerRow);

                            auto *imageLabel = makeLabel(QString{});
                            imageLabel->setPixmap(composeBandedImage(
                                imageWidth, imageHeight, str(layout, "group_key"), revealed));
                            imageLabel->setAlignment(Qt::AlignCenter);
                            imageLabel->setToolTip(barTooltip);
                            block->addWidget(imageLabel);
                        }
                        box->addWidget(blockGroup);
                        continue;
                    }

                    const QJsonObject sample = entry.sample;
                    const int index = sample.value(QStringLiteral("index")).toInt();
                    QString titlePrimary = str(sample, "title_primary");
                    if (titlePrimary.isEmpty())
                        titlePrimary = str(sample, "title");
                    auto *blockGroup = new QGroupBox(titlePrimary, group);
                    auto *block = new QVBoxLayout(blockGroup);
                    block->setContentsMargins(8, 8, 8, 8);

                    auto *headerRow = new QHBoxLayout();
                    const QString titleDetail = str(sample, "title_detail");
                    if (!titleDetail.isEmpty())
                        headerRow->addWidget(hintLabel(titleDetail));
                    headerRow->addStretch(1);
                    const QJsonObject position = sample.value(QStringLiteral("position")).toObject();
                    if (!position.isEmpty()) {
                        const double startFraction = position.value(QStringLiteral("start_fraction")).toDouble();
                        const double widthFraction = position.value(QStringLiteral("width_fraction")).toDouble();
                        const QString positionTooltip =
                            QStringLiteral("Part %1 of %2 (%3% of file · %4)")
                                .arg(position.value(QStringLiteral("slice_index_in_file")).toInt() + 1)
                                .arg(position.value(QStringLiteral("total_slices_in_file")).toInt())
                                .arg(qMax(1, int(std::round(widthFraction * 100.0))))
                                .arg(str(sample, "size_text"));
                        headerRow->addWidget(makeSampleBar(blockGroup, {{startFraction, widthFraction}},
                                                           positionTooltip));
                    }
                    block->addLayout(headerRow);
                    block->addWidget(hintLabel(QStringLiteral("%1 · %2")
                                                   .arg(str(sample, "mime_type"), str(sample, "size_text"))));

                    const QString previewKind = str(sample, "preview_kind");
                    if (previewKind == QLatin1String("image")) {
                        const QPixmap pixmap(str(sample, "preview_image_path"));
                        auto *imageLabel = makeLabel(QString{});
                        if (!pixmap.isNull()) {
                            // 340px + nested group/inspector margins fits the
                            // default inspector pane without a horizontal scrollbar.
                            imageLabel->setPixmap(pixmap.scaled(340, 270, Qt::KeepAspectRatio,
                                                                Qt::SmoothTransformation));
                        } else {
                            imageLabel->setText(QStringLiteral("Preview unavailable. Save or open externally."));
                        }
                        block->addWidget(imageLabel);
                    } else if (previewKind == QLatin1String("text")) {
                        auto *textView = new QPlainTextEdit(blockGroup);
                        textView->setReadOnly(true);
                        textView->setMaximumHeight(150);
                        textView->setPlainText(str(sample, "preview_text"));
                        block->addWidget(textView);
                    } else if (!str(sample, "preview_hint").isEmpty()) {
                        block->addWidget(hintLabel(str(sample, "preview_hint")));
                    }
                    auto *actions = new QHBoxLayout();
                    auto *saveButton = makeButton(QStringLiteral("Save Sample..."), blockGroup);
                    connect(saveButton, &QPushButton::clicked, this, [this, index, sample]() {
                        const QString path = QFileDialog::getSaveFileName(
                            this, QStringLiteral("Save Sample..."), str(sample, "filename"));
                        if (!path.isEmpty()) {
                            m_backend->save_sample(index, rustString(path));
                        }
                    });
                    actions->addWidget(saveButton);
                    auto *openButton = makeButton(QStringLiteral("Open Externally"), blockGroup);
                    connect(openButton, &QPushButton::clicked, this, [this, index]() {
                        m_backend->open_sample(index);
                    });
                    actions->addWidget(openButton);
                    actions->addStretch(1);
                    block->addLayout(actions);
                    box->addWidget(blockGroup);
                }
            } else if (state == QLatin1String("verifying")) {
                box->addWidget(hintLabel(QStringLiteral("Verifying samples...")));
            } else {
                if (!str(samples, "verify_error").isEmpty())
                    box->addWidget(coloredLabel(str(samples, "verify_error"), QStringLiteral("bad")));
                if (state == QLatin1String("note")) {
                    box->addWidget(hintLabel(str(samples, "note")));
                } else {
                    if (!str(samples, "anchor_text").isEmpty())
                        addKvRow(box, QStringLiteral("Anchor block"), str(samples, "anchor_text"), false, true);
                    box->addWidget(hintLabel(str(samples, "note")));
                    if (boolean(samples, "can_verify")) {
                        auto *verifyButton = makeButton(QStringLiteral("Verify & Load Random Samples"), group);
                        connect(verifyButton, &QPushButton::clicked, this, [this, listingId]() {
                            m_backend->verify_samples(rustString(listingId));
                        });
                        box->addWidget(verifyButton);
                    }
                }
            }
        }
    }

    // Start Purchase.
    {
        auto *group = makeSection(QStringLiteral("Start Purchase"), parent);
        parent->removeWidget(group);
        parent->insertWidget(pos++, group);
        QBoxLayout *box = sectionLayout(group);
        const QString pendingId = str(payload, "pending_request_id");
        const auto addCancelPending = [this, box, group, pendingId]() {
            if (pendingId.isEmpty())
                return;
            auto *cancelButton = makeButton(QStringLiteral("Cancel Pending Request"), group);
            connect(cancelButton, &QPushButton::clicked, this, [this, pendingId]() {
                m_backend->cancel_request(rustString(pendingId));
            });
            box->addWidget(cancelButton);
        };
        if (!str(payload, "guard").isEmpty()) {
            box->addWidget(coloredLabel(str(payload, "guard"), str(payload, "guard_class")));
            addCancelPending();
            return;
        }
        if (boolean(payload, "free")) {
            box->addWidget(coloredLabel(
                QStringLiteral("Free release. SHA-256 is verified after download."), QStringLiteral("ok")));
            auto *downloadButton = makeButton(QStringLiteral("Download Free Release..."), group);
            connect(downloadButton, &QPushButton::clicked, this, [this, listingId]() {
                // Decrypts to staging first; onDownloadReady prompts for the save path.
                m_backend->download_free(rustString(listingId));
            });
            box->addWidget(downloadButton);
            addCancelPending();
            return;
        }

        auto *form = new QHBoxLayout();
        form->addWidget(makeLabel(QStringLiteral("Mode")));
        m_modeCombo = new QComboBox(group);
        m_modeCombo->setMinimumWidth(92);
        const QJsonArray modes = payload.value(QStringLiteral("modes")).toArray();
        for (const QJsonValue &mode : modes)
            m_modeCombo->addItem(mode.toString());
        const int defaultIndex = payload.value(QStringLiteral("default_mode_index")).toInt();
        if (defaultIndex >= 0 && defaultIndex < m_modeCombo->count())
            m_modeCombo->setCurrentIndex(defaultIndex);
        form->addWidget(m_modeCombo);
        form->addWidget(makeLabel(QStringLiteral("Quantity")));
        m_quantitySpin = new QSpinBox(group);
        m_quantitySpin->setRange(1, 100);
        m_quantitySpin->setValue(m_quantity);
        connect(m_quantitySpin, &QSpinBox::valueChanged, this, [this](int value) {
            m_quantity = value;
            updatePurchaseTotal();
        });
        form->addWidget(m_quantitySpin);
        m_totalLabel = makeLabel(QString{});
        m_totalLabel->setWordWrap(true);
        m_totalLabel->setMinimumWidth(0);
        QFont totalFont = m_totalLabel->font();
        totalFont.setFamily(QStringLiteral("monospace"));
        totalFont.setBold(true);
        m_totalLabel->setFont(totalFont);
        form->addWidget(m_totalLabel, 1);
        box->addLayout(form);
        updatePurchaseTotal();

        if (boolean(payload, "allow_pwyw")) {
            auto *row = new QHBoxLayout();
            row->addWidget(makeLabel(QStringLiteral("Extra (optional, %1) on top of %2")
                                        .arg(m_minorLabel, str(payload, "price_detail"))));
            m_pwywEdit = new QLineEdit(group);
            m_pwywEdit->setPlaceholderText(QStringLiteral("optional extra in %1").arg(m_minorLabel));
            m_pwywEdit->setText(m_pwyw);
            connect(m_pwywEdit, &QLineEdit::textChanged, this,
                    [this](const QString &text) { m_pwyw = text; });
            row->addWidget(m_pwywEdit, 1);
            box->addLayout(row);
        }

        if (boolean(payload, "is_bch")) {
            auto *row = new QHBoxLayout();
            row->addWidget(makeLabel(QStringLiteral("Refund address")));
            m_changeEdit = new QLineEdit(group);
            m_changeEdit->setPlaceholderText(
                QStringLiteral("optional bitcoincash:... or bchtest:..."));
            m_changeEdit->setText(m_changeAddress);
            connect(m_changeEdit, &QLineEdit::textChanged, this,
                    [this](const QString &text) { m_changeAddress = text; });
            row->addWidget(m_changeEdit, 1);
            box->addLayout(row);
        }

        auto *startButton = makeButton(QStringLiteral("Start Swap"), group);
        connect(startButton, &QPushButton::clicked, this,
                [this, listingId]() {
                    const QString mode =
                        m_modeCombo && m_modeCombo->currentIndex() >= 0
                            ? m_modeCombo->currentText()
                            : QStringLiteral("Manual");
                    m_backend->start_purchase(rustString(listingId), rustString(mode), m_quantitySpin ? m_quantitySpin->value() : m_quantity, rustString(m_pwyw), rustString(m_changeAddress));
                });
        box->addWidget(startButton);
        addCancelPending();
    }
}

void MainWindow::updatePurchaseTotal() {
    if (!m_totalLabel)
        return;
    const qint64 total = m_priceSats * static_cast<qint64>(m_quantitySpin ? m_quantitySpin->value() : m_quantity);
    m_totalLabel->setText(breakable(formatCoinsWith(m_chainLabel, total, m_perCoin, m_minorLabel)));
}

QWidget *MainWindow::buildSwapsPage() {
    auto *page = new QWidget(this);
    auto *root = new QVBoxLayout(page);
    root->setContentsMargins(8, 6, 8, 4);

    auto *splitter = new QSplitter(Qt::Horizontal, page);
    splitter->setChildrenCollapsible(false);

    // Same attached-table pattern as the catalog: the view keeps exactly its
    // columns' width and the inspector absorbs window shrinkage.
    auto *tableContainer = new QWidget(splitter);
    auto *tableLayout = new QVBoxLayout(tableContainer);
    tableLayout->setContentsMargins(0, 0, 0, 0);
    m_swapsModel = new QStandardItemModel(this);
    m_swapsView = makeTable(m_swapsModel,
                            {QStringLiteral("Listing"), QStringLiteral("Chain"),
                             QStringLiteral("Status"), QStringLiteral("Amount"),
                             QStringLiteral("Updated")},
                            {270, 100, 120, 160, 130});
    tableLayout->addWidget(m_swapsView, 1);
    splitter->addWidget(tableContainer);
    connect(m_swapsView->selectionModel(), &QItemSelectionModel::currentChanged, this,
            [this](const QModelIndex &index, const QModelIndex &) {
                if (!index.isValid())
                    return;
                const QString id =
                    m_swapsModel->item(index.row(), 0)->data(Qt::UserRole).toString();
                if (id.isEmpty() || id == m_selectedSwapId)
                    return;
                m_selectedSwapId = id;
                m_refundAddress.clear();
                m_backend->select_swap(rustString(id));
            });

    splitter->addWidget(scrollableInspector(m_swapInspector, m_swapInspectorLayout));
    splitter->setStretchFactor(1, 1);
    splitter->setSizes({790, 474});
    attachTableToSplitter(splitter, tableContainer, m_swapsView);
    root->addWidget(splitter, 1);

    rebuildSwapsTable(QJsonObject{});
    rebuildSwapInspector(m_swapInspectorJson);
    return page;
}

void MainWindow::rebuildSwapsTable(const QJsonObject &payload) {
    if (!m_swapsModel)
        return;
    const QSignalBlocker blocker(m_swapsView->selectionModel());
    m_swapsModel->removeRows(0, m_swapsModel->rowCount());
    const QJsonArray rows = payload.value(QStringLiteral("rows")).toArray();
    int selectedRow = -1;
    for (int r = 0; r < rows.size(); ++r) {
        const QJsonObject row = rows[r].toObject();
        auto *listing = makeItem(str(row, "listing_title"));
        listing->setData(str(row, "request_id"), Qt::UserRole);
        auto *stage = makeItem(str(row, "stage"));
        const QString stageClass = str(row, "stage_class");
        const char *color = stageClass == QLatin1String("ok")      ? kOkColor
                            : stageClass == QLatin1String("warn")  ? kWarnColor
                                                                   : nullptr;
        if (color)
            stage->setForeground(QColor(QLatin1String(color)));
        auto *amount = makeItem(str(row, "amount"));
        amount->setTextAlignment(Qt::AlignRight | Qt::AlignVCenter);
        QFont mono = amount->font();
        mono.setFamily(QStringLiteral("monospace"));
        amount->setFont(mono);
        auto *updated = makeItem(str(row, "updated"));
        QFont mono2 = updated->font();
        mono2.setFamily(QStringLiteral("monospace"));
        updated->setFont(mono2);
        m_swapsModel->appendRow({listing, makeItem(str(row, "chain")), stage, amount, updated});
        if (str(row, "request_id") == m_selectedSwapId)
            selectedRow = r;
    }
    if (selectedRow >= 0) {
        m_swapsView->selectionModel()->setCurrentIndex(
            m_swapsModel->index(selectedRow, 0),
            QItemSelectionModel::ClearAndSelect | QItemSelectionModel::Rows);
    }
}

void MainWindow::rebuildSwapInspector(const QJsonObject &payload) {
    if (!m_swapInspectorLayout)
        return;
    if (m_refundEdit)
        m_refundAddress = m_refundEdit->text();
    m_qrLabel = nullptr;
    m_refundEdit = nullptr;
    clearLayoutKeepLast(m_swapInspectorLayout);
    QBoxLayout *parent = m_swapInspectorLayout;
    // Insert after position 0..: contents are built directly and the stretch stays last.
    const auto appendWidget = [&parent](QWidget *widget) { parent->insertWidget(parent->count() - 1, widget); };
    const auto appendLayout = [&parent](QLayout *layout) { parent->insertLayout(parent->count() - 1, layout); };

    if (!boolean(payload, "present")) {
        m_selectedSwapId.clear();
        m_swapTerminal = true;
        appendWidget(hintLabel(str(payload, "hint")));
        return;
    }

    const QString requestId = str(payload, "request_id");
    if (requestId != m_selectedSwapId) {
        m_selectedSwapId = requestId;
        m_refundAddress.clear();
    }
    const QString kMaster = str(payload, "k_master_hex");
    const QString requestStatus = str(payload, "request_status");
    const bool cancelled = boolean(payload, "cancelled");
    m_swapTerminal = cancelled || !kMaster.isEmpty() || requestStatus == QLatin1String("Refunded") ||
                     requestStatus == QLatin1String("Cancelled");

    auto *headerRow = new QHBoxLayout();
    auto *title = makeLabel(str(payload, "listing_title"));
    QFont titleFont = title->font();
    titleFont.setBold(true);
    titleFont.setPointSize(13);
    title->setFont(titleFont);
    title->setWordWrap(true);
    headerRow->addWidget(title, 1);
    headerRow->addWidget(pillLabel(str(payload, "chain_network"), QStringLiteral("info")));
    headerRow->addWidget(pillLabel(str(payload, "stage_label"), QStringLiteral("ok")));
    if (!requestStatus.isEmpty())
        headerRow->addWidget(pillLabel(requestStatus, QStringLiteral("warn")));
    appendLayout(headerRow);

    {
        auto *identity = new QVBoxLayout();
        addKvRow(identity, QStringLiteral("Storefront"), str(payload, "storefront_url"), false, true);
        addKvRow(identity, QStringLiteral("Request ID"), requestId, true, true);
        addKvRow(identity, QStringLiteral("Listing ID"), str(payload, "listing_id"), true, true);
        appendLayout(identity);
    }

    {
        auto *controls = new QHBoxLayout();
        auto *syncButton = makeButton(QStringLiteral("Refresh"));
        connect(syncButton, &QPushButton::clicked, this, [this, requestId]() {
            m_backend->sync_swap(rustString(requestId));
        });
        controls->addWidget(syncButton);
        controls->addWidget(hintLabel(QStringLiteral("Auto-refreshes every 5 seconds.")));
        controls->addStretch(1);
        appendLayout(controls);
    }

    // Funding.
    {
        auto *group = new QGroupBox(QStringLiteral("Funding"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        const QString fundingState = str(payload, "funding_state");
        if (fundingState == QLatin1String("waiting_offer")) {
            box->addWidget(hintLabel(QStringLiteral("Waiting for the seller's offer.")));
        } else if (fundingState == QLatin1String("cancelled")) {
            box->addWidget(hintLabel(QStringLiteral("This request was cancelled.")));
        } else if (fundingState == QLatin1String("pay")) {
            auto *qrRow = new QHBoxLayout();
            m_qrLabel = new QLabel(group);
            m_qrLabel->setFixedSize(184, 184);
            m_qrLabel->setStyleSheet(QStringLiteral("background: white; border: 1px solid #D8D4E8;"));
            qrRow->addWidget(m_qrLabel);
            auto *facts = new QVBoxLayout();
            addKvRow(facts, QStringLiteral("Escrow address"), str(payload, "escrow_address"), true, true);
            addKvRow(facts, QStringLiteral("Exact amount"), str(payload, "amount_detail"), false, true);
            addKvRow(facts, QStringLiteral("Payment URI"), str(payload, "payment_uri"), true, true);
            if (!str(payload, "timeout_text").isEmpty())
                addKvRow(facts, QStringLiteral("Refund timeout"), str(payload, "timeout_text"));
            qrRow->addLayout(facts, 1);
            box->addLayout(qrRow);

            auto *payActions = new QHBoxLayout();
            const QString paymentUri = str(payload, "payment_uri");
            auto *copyButton = makeButton(QStringLiteral("Copy Payment URI"), group);
            connect(copyButton, &QPushButton::clicked, this, [paymentUri]() {
                QApplication::clipboard()->setText(paymentUri);
            });
            payActions->addWidget(copyButton);
            auto *openButton = makeButton(QStringLiteral("Open in Wallet"), group);
            connect(openButton, &QPushButton::clicked, this, [paymentUri]() {
                QDesktopServices::openUrl(QUrl(paymentUri, QUrl::TolerantMode));
            });
            payActions->addWidget(openButton);
            payActions->addStretch(1);
            box->addLayout(payActions);

            if (!str(payload, "funded_outpoint").isEmpty()) {
                box->addWidget(coloredLabel(str(payload, "funded_outpoint"), QStringLiteral("ok")));
                box->addWidget(hintLabel(QStringLiteral("Payment detected. Waiting for the seller to claim.")));
            } else {
                box->addWidget(hintLabel(QStringLiteral("Pay the exact amount. Payment is detected automatically.")));
                auto *cancelButton = makeButton(QStringLiteral("Cancel Request"), group);
                connect(cancelButton, &QPushButton::clicked, this, [this, requestId]() {
                    m_backend->cancel_request(rustString(requestId));
                });
                box->addWidget(cancelButton);
            }
        }
    }

    // Settlement checklist.
    {
        auto *group = new QGroupBox(QStringLiteral("Settlement"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        const QJsonObject checklist = payload.value(QStringLiteral("checklist")).toObject();
        addChecklistRow(box, QStringLiteral("Listing ML-DSA-65 signature verified"),
                        boolean(checklist, "listing_sig"));
        addChecklistRow(box, QStringLiteral("Seller offer opened and verified"), boolean(checklist, "offer"));
        addChecklistRow(box, QStringLiteral("Key-wrap proof verified"), boolean(checklist, "zk_wrap"));
        addChecklistRow(box, QStringLiteral("Escrow address derived"), boolean(checklist, "escrow"));
        addChecklistRow(box, QStringLiteral("Escrow funded"), boolean(checklist, "funded"));
        addChecklistRow(box, QStringLiteral("Seller claimed, K_master unwrapped"), boolean(checklist, "claimed"));
        if (!str(payload, "sync_note").isEmpty())
            box->addWidget(hintLabel(str(payload, "sync_note")));

        if (!kMaster.isEmpty()) {
            box->addWidget(coloredLabel(QStringLiteral("K_master unwrapped and verified against h_master."),
                                        QStringLiteral("ok")));
            addKvRow(box, QStringLiteral("K_master"), kMaster, true, true);
            if (!str(payload, "claim_tx_id").isEmpty())
                addKvRow(box, QStringLiteral("Claim TxID"), str(payload, "claim_tx_id"), true, true);
            if (!str(payload, "preimage_t_hex").isEmpty())
                addKvRow(box, QStringLiteral("Preimage"), str(payload, "preimage_t_hex"), true, true);
            auto *decryptButton = makeButton(QStringLiteral("Download & Decrypt..."), group);
            connect(decryptButton, &QPushButton::clicked, this, [this, requestId]() {
                // Decrypts to staging first; onDownloadReady prompts for the save path.
                m_backend->decrypt_swap(rustString(requestId));
            });
            box->addWidget(decryptButton);
            const QJsonArray outputs = payload.value(QStringLiteral("outputs")).toArray();
            for (const QJsonValue &value : outputs) {
                const QJsonObject output = value.toObject();
                auto *line = new QHBoxLayout();
                line->addWidget(coloredLabel(str(output, "label"), QStringLiteral("ok")), 1);
                line->addWidget(makeLabel(str(output, "path")));
                line->addWidget(hintLabel(
                    QStringLiteral("SHA-256 %1 (%2)").arg(str(output, "sha256_short"), str(output, "size_text"))));
                box->addLayout(line);
            }
        } else if (!cancelled) {
            box->addWidget(hintLabel(QStringLiteral("Locked until the seller claims the escrow.")));
        }
    }

    const QJsonObject escrowStatus = payload.value(QStringLiteral("escrow_status")).toObject();
    const bool hasEscrowStatus = !escrowStatus.isEmpty();
    const auto escrowStatusText = [&escrowStatus]() {
        if (escrowStatus.isEmpty())
            return QStringLiteral("Maturity unknown. Refresh to retry.");
        QString pill;
        if (boolean(escrowStatus, "claim_pending"))
            pill = QStringLiteral("seller claim pending");
        else if (!str(escrowStatus, "claim_tx_id").isEmpty())
            pill = QStringLiteral("seller claimed");
        else if (boolean(escrowStatus, "spent"))
            pill = QStringLiteral("escrow spent");
        else if (boolean(escrowStatus, "can_refund"))
            pill = QStringLiteral("refund matured");
        else
            pill = QStringLiteral("timelock pending");
        return QStringLiteral("confirmations: %1    remaining: %2 %3    %4")
            .arg(escrowStatus.value(QStringLiteral("confirmations")).toVariant().toString(),
                 escrowStatus.value(QStringLiteral("blocks_remaining")).toVariant().toString(),
                 str(escrowStatus, "unit_label"), pill);
    };

    // Seller claim.
    if (boolean(payload, "claim_detected") && kMaster.isEmpty() && !cancelled) {
        auto *group = new QGroupBox(QStringLiteral("Seller Claim"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        box->addWidget(makeLabel(escrowStatusText()));
        box->addWidget(hintLabel(QStringLiteral(
            "The seller has claimed this escrow. Refunds are disabled; your decryption key is recovered automatically.")));
        if (!str(escrowStatus, "claim_tx_id").isEmpty())
            addKvRow(box, QStringLiteral("Claim TxID"), str(escrowStatus, "claim_tx_id"), true, true);
        if (boolean(escrowStatus, "claim_pending"))
            box->addWidget(hintLabel(QStringLiteral("The claim is in the mempool — waiting for confirmation.")));
        auto *recoverButton = makeButton(QStringLiteral("Recover Key"), group);
        connect(recoverButton, &QPushButton::clicked, this, [this, requestId]() {
            m_backend->sync_swap(rustString(requestId));
        });
        box->addWidget(recoverButton);
    }

    // Refund.
    if (boolean(payload, "refund_visible")) {
        auto *group = new QGroupBox(QStringLiteral("Refund"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        box->addWidget(makeLabel(escrowStatusText()));
        auto *addressRow = new QHBoxLayout();
        addressRow->addWidget(makeLabel(QStringLiteral("Refund address")));
        m_refundEdit = new QLineEdit(group);
        m_refundEdit->setPlaceholderText(QStringLiteral("wallet address for the refund"));
        m_refundEdit->setText(m_refundAddress);
        connect(m_refundEdit, &QLineEdit::textChanged, this,
                [this](const QString &text) { m_refundAddress = text; });
        addressRow->addWidget(m_refundEdit, 1);
        box->addLayout(addressRow);

        const bool matured = !hasEscrowStatus || (boolean(escrowStatus, "can_refund") && !boolean(escrowStatus, "spent"));
        auto *buttons = new QHBoxLayout();
        auto *dryButton = makeButton(QStringLiteral("Dry-Run Refund"), group);
        connect(dryButton, &QPushButton::clicked, this, [this, requestId]() {
            m_backend->refund_swap(rustString(requestId), rustString(m_refundAddress), true);
        });
        buttons->addWidget(dryButton);
        auto *broadcastButton = makeButton(QStringLiteral("Sign & Broadcast Refund"), group);
        broadcastButton->setEnabled(matured);
        broadcastButton->setToolTip(matured ? QStringLiteral("Broadcast the signed refund")
                                            : QStringLiteral("Available once the timelock matures"));
        connect(broadcastButton, &QPushButton::clicked, this, [this, requestId]() {
            m_backend->refund_swap(rustString(requestId), rustString(m_refundAddress), false);
        });
        buttons->addWidget(broadcastButton);
        buttons->addStretch(1);
        box->addLayout(buttons);
        if (!matured)
            box->addWidget(hintLabel(QStringLiteral("Timelock not matured. A dry run still works.")));

        const QJsonObject result = payload.value(QStringLiteral("refund_result")).toObject();
        if (!result.isEmpty()) {
            const bool dryRun = boolean(result, "dry_run");
            box->addWidget(coloredLabel(dryRun ? QStringLiteral("Dry run (not broadcast)")
                                               : QStringLiteral("Broadcast result"),
                                        dryRun ? QStringLiteral("warn") : QStringLiteral("ok")));
            if (!str(result, "refund_tx_id").isEmpty())
                addKvRow(box, QStringLiteral("Refund TxID"), str(result, "refund_tx_id"), true, true);
            addKvRow(box, QStringLiteral("refund amount"), str(result, "amount_detail"), false, true);
            addKvRow(box, QStringLiteral("Refund address"), str(result, "refund_address"), true, true);
            auto *txView = new QPlainTextEdit(group);
            txView->setReadOnly(true);
            txView->setMaximumHeight(140);
            QFont mono = txView->font();
            mono.setFamily(QStringLiteral("monospace"));
            txView->setFont(mono);
            txView->setPlainText(str(result, "signed_tx"));
            box->addWidget(txView);
            for (const QJsonValue &note : result.value(QStringLiteral("notes")).toArray())
                box->addWidget(hintLabel(note.toString()));
        }
    }

    // Receipt / backup.
    {
        auto *group = new QGroupBox(QStringLiteral("Receipt"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        auto *buttons = new QHBoxLayout();
        auto *exportButton = makeButton(QStringLiteral("Save Receipt..."), group);
        connect(exportButton, &QPushButton::clicked, this, [this]() { saveReceiptFlow(); });
        buttons->addWidget(exportButton);
        auto *importButton = makeButton(QStringLiteral("Import Receipt..."), group);
        connect(importButton, &QPushButton::clicked, this, [this]() { importReceiptFlow(); });
        buttons->addWidget(importButton);
        buttons->addStretch(1);
        box->addLayout(buttons);
        box->addWidget(hintLabel(
            QStringLiteral("Receipts hold the keys to sync, decrypt and refund on any machine.")));
    }
}

QWidget *MainWindow::buildVaultPage() {
    auto *page = new QWidget(this);
    auto *root = new QVBoxLayout(page);
    root->setContentsMargins(8, 6, 8, 4);
    auto *scroll = new QScrollArea(page);
    scroll->setWidgetResizable(true);
    scroll->setHorizontalScrollBarPolicy(Qt::ScrollBarPolicy::ScrollBarAlwaysOff);
    m_vaultContainer = new QWidget(scroll);
    m_vaultLayout = new QVBoxLayout(m_vaultContainer);
    m_vaultLayout->setContentsMargins(8, 8, 8, 8);
    m_vaultLayout->setSpacing(10);
    m_vaultLayout->addStretch(1);
    scroll->setWidget(m_vaultContainer);
    root->addWidget(scroll, 1);
    rebuildVaultTab();
    return page;
}

void MainWindow::rebuildVaultTab() {
    if (!m_vaultLayout)
        return;
    clearLayoutKeepLast(m_vaultLayout);
    QBoxLayout *parent = m_vaultLayout;
    const auto appendWidget = [&parent](QWidget *widget) { parent->insertWidget(parent->count() - 1, widget); };
    const auto appendLayout = [&parent](QLayout *layout) { parent->insertLayout(parent->count() - 1, layout); };

    // Local Vault.
    {
        auto *group = new QGroupBox(QStringLiteral("Local Vault"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        addKvRow(box, QStringLiteral("Vault file"), str(m_vault, "vault_path"), true, true);
        const qint64 swaps = m_vault.value(QStringLiteral("swaps_count")).toVariant().toLongLong();
        auto *countLabel = makeLabel(QStringLiteral("%1 swap(s) saved").arg(swaps));
        QFont bold = countLabel->font();
        bold.setBold(true);
        countLabel->setFont(bold);
        box->addWidget(countLabel);
        auto *buttons = new QHBoxLayout();
        auto *importButton = makeButton(QStringLiteral("Import Receipt..."), group);
        connect(importButton, &QPushButton::clicked, this, [this]() { importReceiptFlow(); });
        buttons->addWidget(importButton);
        auto *refreshButton = makeButton(QStringLiteral("Refresh"), group);
        connect(refreshButton, &QPushButton::clicked, this, [this]() { m_backend->refresh_vault(); });
        buttons->addWidget(refreshButton);
        buttons->addStretch(1);
        box->addLayout(buttons);
    }

    // Saved storefronts.
    {
        auto *group = new QGroupBox(QStringLiteral("Saved Storefronts"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        const QJsonArray saved = m_vault.value(QStringLiteral("saved_storefronts")).toArray();
        if (saved.isEmpty()) {
            box->addWidget(hintLabel(QStringLiteral("No saved storefronts yet.")));
        }
        for (const QJsonValue &value : saved) {
            const QString url = value.toString();
            auto *row = new QHBoxLayout();
            row->addWidget(makeLabel(url), 1);
            auto *connectButton = makeButton(QStringLiteral("Connect"), group);
            connect(connectButton, &QPushButton::clicked, this, [this, url]() {
                connectToUrl(url);
            });
            row->addWidget(connectButton);
            auto *removeButton = makeButton(QStringLiteral("Remove"), group);
            connect(removeButton, &QPushButton::clicked, this, [this, url]() {
                m_backend->remove_storefront(rustString(url));
            });
            row->addWidget(removeButton);
            box->addLayout(row);
        }
        auto *buttons = new QHBoxLayout();
        auto *addButton = makeButton(QStringLiteral("Save Current Storefront"), group);
        connect(addButton, &QPushButton::clicked, this, [this]() {
            const QString url =
                m_urlEdit && !m_urlEdit->text().trimmed().isEmpty() ? m_urlEdit->text() : m_currentUrl;
            m_backend->save_storefront(rustString(url));
        });
        buttons->addWidget(addButton);
        buttons->addStretch(1);
        box->addLayout(buttons);
    }

    // Pinned creators (TOFU).
    {
        auto *group = new QGroupBox(QStringLiteral("Pinned Creators"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        const QJsonArray pinned = m_vault.value(QStringLiteral("pinned")).toArray();
        if (pinned.isEmpty()) {
            box->addWidget(hintLabel(QStringLiteral("No pinned creators yet.")));
        }
        for (const QJsonValue &value : pinned) {
            const QJsonObject creator = value.toObject();
            auto *row = new QHBoxLayout();
            auto *name = makeLabel(str(creator, "creator_name"), group);
            QFont bold = name->font();
            bold.setBold(true);
            name->setFont(bold);
            row->addWidget(name);
            row->addWidget(makeLabel(str(creator, "creator_id")));
            auto *fingerprint = makeLabel(str(creator, "public_key_sha256"));
            fingerprint->setToolTip(str(creator, "public_key_sha256"));
            QFont mono = fingerprint->font();
            mono.setFamily(QStringLiteral("monospace"));
            fingerprint->setFont(mono);
            row->addWidget(fingerprint, 1);
            if (!str(creator, "verified_domain").isEmpty())
                row->addWidget(pillLabel(str(creator, "verified_domain"), QStringLiteral("ok")));
            const QString creatorId = str(creator, "creator_id");
            auto *unpinButton = makeButton(QStringLiteral("Unpin"), group);
            connect(unpinButton, &QPushButton::clicked, this, [this, creatorId]() {
                m_backend->unpin_creator(rustString(creatorId));
            });
            row->addWidget(unpinButton);
            box->addLayout(row);
            if (!str(creator, "pinned_at").isEmpty())
                box->addWidget(hintLabel(QStringLiteral("pinned %1").arg(str(creator, "pinned_at"))));
        }
        box->addWidget(hintLabel(QStringLiteral(
            "Pin integrity is checked against the inspected listing in the Catalog tab's Verification section.")));
    }

    // Diagnostics.
    {
        auto *group = new QGroupBox(QStringLiteral("Diagnostics"));
        auto *box = new QVBoxLayout(group);
        box->setContentsMargins(8, 8, 8, 8);
        appendWidget(group);
        if (!boolean(m_connection, "connected")) {
            box->addWidget(hintLabel(QStringLiteral("Not connected.")));
        } else {
            addKvRow(box, QStringLiteral("Storefront URL"), str(m_connection, "url"), true, true);
            addKvRow(box, QStringLiteral("API version"), str(m_connection, "api_version_label"));
            addKvRow(box, QStringLiteral("Chain"), str(m_connection, "chain"));
            addKvRow(box, QStringLiteral("Network"), str(m_connection, "network"));
            auto *helperRow = new QHBoxLayout();
            helperRow->addWidget(makeLabel(QStringLiteral("Chain helper")), 1);
            helperRow->addWidget(pillLabel(QStringLiteral("Ready"), QStringLiteral("ok")));
            box->addLayout(helperRow);
            addKvRow(box, QStringLiteral("Capabilities"), str(m_connection, "capabilities"));
            addKvRow(box, QStringLiteral("Storefront name"), str(m_connection, "name"));
        }
    }
    Q_UNUSED(appendLayout);
}

void MainWindow::importReceiptFlow() {
    const QString path = QFileDialog::getOpenFileName(
        this, QStringLiteral("Import Receipt..."), QString{},
        QStringLiteral("Hashwick receipts (*.hashwick-receipt);;All files (*)"));
    if (!path.isEmpty()) {
        m_backend->import_receipt(rustString(path), rustString(QString{}));
    }
}

void MainWindow::saveReceiptFlow() {
    if (m_selectedSwapId.isEmpty() || !boolean(m_swapInspectorJson, "present")) {
        setStatus(QStringLiteral("Select a swap before saving its receipt"), QStringLiteral("warn"));
        return;
    }
    const QString suggested = sanitizeComponent(str(m_swapInspectorJson, "listing_id")) +
                              QStringLiteral(".hashwick-receipt");
    const QString path = QFileDialog::getSaveFileName(
        this, QStringLiteral("Save Receipt..."), suggested,
        QStringLiteral("Hashwick receipts (*.hashwick-receipt);;All files (*)"));
    if (path.isEmpty())
        return;
    bool ok = false;
    const QString passphrase = QInputDialog::getText(
        this, QStringLiteral("Receipt passphrase"),
        QStringLiteral("Passphrase (leave empty for a plain receipt):"), QLineEdit::Password,
        QString{}, &ok);
    if (!ok)
        return;
    m_backend->export_receipt(rustString(m_selectedSwapId), rustString(path), rustString(passphrase));
}


