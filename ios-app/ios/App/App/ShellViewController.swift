import UIKit
import WebKit
import Capacitor

extension UIColor {
    /// --color-surface in src/app.css, so that nothing flashes white before the page is there.
    static let surface = UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0x13 / 255, green: 0x14 / 255, blue: 0x16 / 255, alpha: 1)
        : UIColor(red: 0xfa / 255, green: 0xfa / 255, blue: 0xfa / 255, alpha: 1)
    }
}

/// The native bar at the top, and the page between it and the keyboard.
class ShellViewController: UIViewController {
    private let page = PageViewController()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .surface
        edgesForExtendedLayout = [.left, .right, .bottom]
        navigationItem.largeTitleDisplayMode = .never

        addChild(page)
        view.addSubview(page.view)
        page.view.translatesAutoresizingMaskIntoConstraints = false
        // Down to the edge of the screen (the page keeps clear of the home indicator
        // itself), and up with the keyboard, so that no field is ever behind it.
        // On iOS 16 it ends above the home indicator instead.
        if #available(iOS 17.0, *) { view.keyboardLayoutGuide.usesBottomSafeArea = false }
        NSLayoutConstraint.activate([
            page.view.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            page.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            page.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            page.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
        page.didMove(toParent: self)
        page.shell.show = { [weak self] bar in self?.show(bar) }
    }

    private func show(_ bar: ShellPlugin.Bar) {
        navigationItem.title = bar.title
        page.webView?.allowsBackForwardNavigationGestures = bar.swipe
        guard !bar.left.isEmpty else { navigationItem.leftBarButtonItem = nil; return }
        let press = UIAction { [weak self] _ in self?.page.shell.notifyListeners("left", data: [:]) }
        let button = UIBarButtonItem(title: bar.arrow ? nil : bar.left, primaryAction: press)
        if bar.arrow {
            button.image = UIImage(systemName: "chevron.backward")
            button.accessibilityLabel = "返回\(bar.left)"
        } else {
            button.title = bar.left
        }
        navigationItem.leftBarButtonItem = button
    }
}

class PageViewController: CAPBridgeViewController {
    let shell = ShellPlugin()

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(shell)
        guard let webView else { return }
        webView.isOpaque = false
        webView.backgroundColor = .surface
        webView.scrollView.backgroundColor = .surface
        webView.scrollView.bounces = true
        webView.scrollView.keyboardDismissMode = .interactive
    }
}
