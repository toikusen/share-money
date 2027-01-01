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
    private let edge = UIScreenEdgePanGestureRecognizer()

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .surface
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
            // An iPhone Duo has the time and the back button at the side
            page.view.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            page.view.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            page.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)
        ])
        page.didMove(toParent: self)
        page.shell.show = { [weak self] bar in self?.show(bar) }

        edge.edges = .left
        edge.isEnabled = false
        edge.addTarget(self, action: #selector(swipeBack))
        view.addGestureRecognizer(edge)
        page.webView?.scrollView.panGestureRecognizer.require(toFail: edge)
    }

    /// Back with the finger, the same way as the button. The gesture of the web view
    /// itself slides the page away but never goes back to an address with only another #.
    @objc private func swipeBack() {
        let width = view.bounds.width, moved = max(0, edge.translation(in: view).x)
        switch edge.state {
        case .changed:
            page.view.transform = CGAffineTransform(translationX: moved, y: 0)
        case .ended where moved + edge.velocity(in: view).x * 0.2 > width / 2:
            UIView.animate(withDuration: 0.2, animations: { self.page.view.transform = CGAffineTransform(translationX: width, y: 0) }, completion: { _ in
                self.page.shell.notifyListeners("left", data: [:])
                self.page.view.alpha = 0
                self.page.view.transform = .identity
                // By now the page shows where it went.
                UIView.animate(withDuration: 0.2, delay: 0.1) { self.page.view.alpha = 1 }
            })
        case .ended, .cancelled, .failed:
            UIView.animate(withDuration: 0.2) { self.page.view.transform = .identity }
        default: break
        }
    }

    private func show(_ bar: ShellPlugin.Bar) {
        navigationItem.title = bar.title
        edge.isEnabled = bar.swipe
        page.letPull(bar.pull)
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
    private let puller = UIRefreshControl()
    private var mayPull = false

    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(shell)
        guard let webView else { return }
        webView.isOpaque = false
        webView.backgroundColor = .surface
        webView.scrollView.backgroundColor = .surface
        webView.scrollView.bounces = true
        webView.scrollView.keyboardDismissMode = .interactive
        // Also a page that is shorter than the screen
        webView.scrollView.alwaysBounceVertical = true
        puller.addAction(UIAction { [weak self] _ in self?.shell.notifyListeners("pulled", data: [:]) }, for: .valueChanged)
        shell.endPull = { [weak self] in self?.puller.endRefreshing() }
    }

    /// Without the control nothing can be pulled: under a window, while nobody is signed in, and after the
    /// page was loaded again, which never says that it is done with what was pulled before.
    func letPull(_ may: Bool) {
        mayPull = may
        guard let scroll = webView?.scrollView else { return }
        if may {
            if scroll.refreshControl == nil { scroll.refreshControl = puller }
            return
        }
        // Taken away while it still turns, it could leave its room above the page. Always later: told twice in a
        // row, it does not say any more that it turns. What is pulled meanwhile ends at once (mayPull).
        puller.endRefreshing()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            if self?.mayPull == false { scroll.refreshControl = nil }
        }
    }
}
