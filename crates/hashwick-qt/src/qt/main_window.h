#pragma once

#include <QMainWindow>
#include <QMetaMethod>
#include <QIcon>
#include <QJsonObject>
#include <QPixmap>
#include <QString>
#include <QVector>

class QLabel;
class QProgressBar;
class QComboBox;
class QLineEdit;
class QPlainTextEdit;
class QPushButton;
class QSpinBox;
class QStandardItemModel;
class QTableView;
class QTabWidget;
class QTimer;
class QUrl;
class QWidget;
class QMenu;
class QBoxLayout;
class QLayout;

namespace hashwick_qt {
class Backend;
}

// Brand mark rendering + app icon (defined in main_window.cpp).
QPixmap hashwickMarkPixmap(int size);
QIcon hashwickAppIcon();

// Hand-written Qt Widgets shell. All domain logic lives in the Rust CXX-Qt `Backend`
// QObject; this window renders the JSON payloads it emits and calls its invokables.
// (No Q_OBJECT here: signal connections use functor lambdas with this window as the
// context object, so moc is not needed for this class.)
class MainWindow : public QMainWindow {
    Q_OBJECT

public:
    explicit MainWindow(hashwick_qt::Backend *backend);
    ~MainWindow() override = default;

private:
    // Backend plumbing.
    hashwick_qt::Backend *m_backend;
    void setStatus(const QString &message, const QString &kind);

private slots:
    void onStatusChanged(const QString &message, const QString &kind);
    void onBusyChanged(int activeJobs);
    void onConnectionChanged(const QString &json);
    void onListingsChanged(const QString &json);
    void onInspectorChanged(const QString &json);
    void onSwapsChanged(const QString &json);
    void onSwapInspectorChanged(const QString &json);
    void onVaultChanged(const QString &json);
    void onPurchaseStarted(const QString &requestId);
    void onQrChanged(int width, int height, const QString &rgbaBase64);
    void onPassphraseRequired(const QString &path);
    void onFileOpenRequested(const QString &path);
    void onDownloadReady(const QString &json);
    void onDownloadProgress(const QString &json);

private:
    // Shell widgets.
    QTabWidget *m_tabs = nullptr;
    QLineEdit *m_urlEdit = nullptr;
    QPushButton *m_storefrontsButton = nullptr;
    QMenu *m_storefrontsMenu = nullptr;
    QLabel *m_statusHost = nullptr;
    QLabel *m_statusChain = nullptr;
    QLabel *m_statusHelper = nullptr;
    QLabel *m_statusVault = nullptr;
    QLabel *m_statusMessage = nullptr;
    QLabel *m_statusBusy = nullptr;
    QProgressBar *m_downloadBar = nullptr;

    // Catalog tab.
    QLineEdit *m_searchEdit = nullptr;
    QComboBox *m_sortCombo = nullptr;
    QComboBox *m_categoryCombo = nullptr;
    QTableView *m_catalogView = nullptr;
    QStandardItemModel *m_catalogModel = nullptr;
    QLabel *m_pageInfo = nullptr;
    QPushButton *m_prevPageButton = nullptr;
    QPushButton *m_nextPageButton = nullptr;
    QWidget *m_catalogInspector = nullptr;
    QBoxLayout *m_catalogInspectorLayout = nullptr;

    // Swaps tab.
    QTableView *m_swapsView = nullptr;
    QStandardItemModel *m_swapsModel = nullptr;
    QWidget *m_swapInspector = nullptr;
    QBoxLayout *m_swapInspectorLayout = nullptr;
    QTimer *m_syncTimer = nullptr;

    // Vault & Trust tab.
    QWidget *m_vaultContainer = nullptr;
    QBoxLayout *m_vaultLayout = nullptr;

    // Inspector-local widgets that outlive a rebuild only through member pointers.
    QLabel *m_qrLabel = nullptr;
    QSpinBox *m_quantitySpin = nullptr;
    QLineEdit *m_pwywEdit = nullptr;
    QLineEdit *m_changeEdit = nullptr;
    QComboBox *m_modeCombo = nullptr;
    QLabel *m_totalLabel = nullptr;
    QLineEdit *m_refundEdit = nullptr;

    // Last payloads from the backend.
    QJsonObject m_connection;
    QJsonObject m_listings;
    QJsonObject m_inspector;
    QJsonObject m_swapInspectorJson;
    QJsonObject m_vault;

    // UI state mirrored from the payloads / widgets.
    QString m_selectedListingId;
    QString m_selectedSwapId;
    QString m_currentUrl;
    bool m_swapTerminal = true;
    int m_quantity = 1;
    QString m_pwyw;
    QString m_changeAddress;
    QString m_refundAddress;
    qint64 m_priceSats = 0;
    qint64 m_perCoin = 100000000;
    QString m_chainLabel = QStringLiteral("BCH");
    QString m_minorLabel = QStringLiteral("sats");

    QWidget *buildCatalogPage();
    QWidget *buildSwapsPage();
    QWidget *buildVaultPage();
    QWidget *buildToolbar();
    QWidget *buildStatusBar();

    void rebuildCatalogTable(const QJsonObject &payload);
    void rebuildCatalogInspector(const QJsonObject &payload);
    void rebuildSwapsTable(const QJsonObject &payload);
    void rebuildSwapInspector(const QJsonObject &payload);
    void rebuildVaultTab();
    void rebuildStorefrontsMenu();
    void updatePurchaseTotal();

    void importReceiptFlow();
    void saveReceiptFlow();
    void refreshCatalog(bool resetOffset);
    void connectToUrl(const QString &url);
};
