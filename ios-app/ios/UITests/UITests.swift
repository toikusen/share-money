import XCTest

/// The trial app on a simulator: what WebKit without the iPhone around it (test/browser.mjs) cannot show.
/// Started by run.mjs, which also answers `ctl`. Every test stands on its own.
final class UITests: XCTestCase {
    let app = XCUIApplication(bundleIdentifier: "com.tuyucheng.sharemoney")
    let env = ProcessInfo.processInfo.environment
    var look: String { env["LOOK"] ?? "light" }
    var web: XCUIElement { app.webViews.firstMatch }
    var bar: XCUIElement { app.navigationBars.firstMatch }

    override func setUp() { continueAfterFailure = false }
    override func tearDown() {
        guard testRun?.hasSucceeded == false, let shots = env["SHOTS"] else { return }
        let test = name.filter(\.isLetter)
        try? shot("FAILED-\(test)")
        try? app.debugDescription.write(toFile: "\(shots)/FAILED-\(test)-\(look).txt", atomically: true, encoding: .utf8)
    }

    // MARK: - Looking and pressing

    /// Only with a folder to put them in
    func shot(_ name: String) throws {
        guard let shots = env["SHOTS"] else { return }
        Thread.sleep(forTimeInterval: 0.8)
        try XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(shots)/\(name)-\(look).png"))
    }
    @discardableResult func seen(_ e: XCUIElement, _ s: TimeInterval = 20) -> XCUIElement { XCTAssertTrue(e.waitForExistence(timeout: s), "\(e)"); return e }
    func text(_ part: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    func type(_ field: XCUIElement, _ value: String) { seen(field).tap(); field.typeText(value) }
    func back() { bar.buttons.firstMatch.tap() }
    func scroll(to e: XCUIElement) { for _ in 0..<5 where !e.isHittable { web.swipeUp() } }

    /// Asks run.mjs for something that only the server can do or know
    @discardableResult func ctl(_ what: String) -> String {
        let done = expectation(description: what)
        var said = "?"
        URLSession.shared.dataTask(with: URL(string: "http://localhost:3390/\(what)")!) { data, _, error in
            said = data.map { String(decoding: $0, as: UTF8.self) } ?? "\(String(describing: error))"
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 20)
        return said
    }
    func rows(_ title: String) -> String { ctl("rows/\(title.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)") }

    // MARK: - Ways through the app

    func signIn() {
        type(web.secureTextFields["密碼"], env["PASSWORD"]!)
        seen(web.buttons["登入"]).tap()
    }
    /// The list of ledgers, signing in first when nobody is
    func openApp() {
        app.launch()
        if !text("京都五天").waitForExistence(timeout: 8) { signIn() }
        seen(text("京都五天"))
    }
    func open(_ ledger: String) { seen(text(ledger)).tap(); seen(text("費用明細")) }
    func signOut() {
        seen(web.links["設定"]).tap(); seen(app.navigationBars["設定"])
        let button = seen(web.buttons["登出"])
        scroll(to: button); button.tap()
        seen(web.secureTextFields["密碼"])
    }
    func fill(_ title: String) {
        seen(web.buttons["記一筆"]).tap()
        type(web.textFields["費用名稱"], title)
        type(web.textFields["金額"], "100")
    }
    func send() {
        let button = web.buttons["新增費用"]
        scroll(to: button); button.tap()
    }
    func openTripSettings() { seen(web.links["設定"]).tap(); seen(app.navigationBars["帳本設定"]) }

    // MARK: - Places

    func inTheSafeArea(_ top: XCUIElement, _ bottom: XCUIElement) {
        XCTAssertGreaterThanOrEqual(top.frame.minY, bar.frame.maxY, "under the bar")
        for _ in 0..<5 where bottom.frame.maxY > app.frame.maxY - 34 { web.swipeUp() }
        XCTAssertLessThanOrEqual(bottom.frame.maxY, app.frame.maxY - 34, "under the home indicator")
    }
    func aboveTheKeyboard(_ e: XCUIElement) {
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8), "no keyboard")
        Thread.sleep(forTimeInterval: 1)
        XCTAssertLessThanOrEqual(e.frame.maxY, app.keyboards.firstMatch.frame.minY, "behind the keyboard")
        XCTAssertGreaterThanOrEqual(e.frame.minY, bar.frame.maxY, "under the bar")
    }
    /// The time and the back button are not on top of the page, wherever this iPhone has them.
    func nothingOnTop() {
        for b in app.navigationBars.buttons.allElementsBoundByIndex { XCTAssertFalse(web.frame.intersects(b.frame), "\(b.label) is on top of the page") }
    }
    var sheet: XCUIElement { app.otherElements["ActivityListView"] }
    func closeSheet() {
        let close = app.buttons.matching(NSPredicate(format: "label IN {'Close', '關閉', 'Cancel', '取消'}")).firstMatch
        if close.waitForExistence(timeout: 3), close.isHittable { close.tap() }
        else { app.coordinate(withNormalizedOffset: .init(dx: 0.5, dy: 0.12)).tap() }
        XCTAssertTrue(sheet.waitForNonExistence(timeout: 8), "the sheet stays")
    }

    // MARK: - Ledgers and recording

    func testSwipeBack() throws {
        openApp()
        let edge = app.coordinate(withNormalizedOffset: .init(dx: 0, dy: 0.5))
        for ledger in ["京都五天", "室友日常"] {
            open(ledger)
            edge.press(forDuration: 0, thenDragTo: app.coordinate(withNormalizedOffset: .init(dx: 0.2, dy: 0.5)), withVelocity: .slow, thenHoldForDuration: 0.5)
            XCTAssertFalse(text("週五聚餐").waitForExistence(timeout: 2), "a short drag stays")
            edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: .init(dx: 0.9, dy: 0.5)))
            seen(text("週五聚餐"), 6)
        }
        try shot("after-swiping-back")
    }

    func testRecord() throws {
        openApp()
        signOut(); try shot("sign-in")
        signIn(); seen(text("京都五天")); try shot("trips")
        open("京都五天"); try shot("ledger")
        seen(text("看結算")).tap(); seen(app.navigationBars["結算"]); try shot("balance")
        back(); seen(text("費用明細"))
        back(); seen(text("週五聚餐"))
        open("室友日常")
        let title = "晚餐 \(look)"
        fill(title)
        aboveTheKeyboard(web.textFields["金額"]); try shot("form")
        send()
        seen(text(title)); try shot("saved")
        XCTAssertEqual(rows(title), "1")
        back(); seen(text("週五聚餐"))
    }

    func testNoAnswer() throws {
        openApp()
        open("室友日常")
        let title = "計程車 \(look)"
        fill(title); ctl("lose"); send()
        seen(text("不確定"), 40); try shot("no-answer")
        XCTAssertEqual(rows(title), "1")
        app.terminate(); ctl("nocheck"); app.launch()
        // Still signed in: read from the Keychain
        open("室友日常"); seen(web.buttons["記一筆"]).tap()
        XCTAssertEqual(seen(web.textFields["費用名稱"]).value as? String, title)
        try shot("after-restart")
        send(); seen(text(title)); XCTAssertEqual(rows(title), "1")
        ctl("check")
    }

    func testLoginEnds() throws {
        openApp()
        open("室友日常")
        let title = "水費 \(look)"
        fill(title); ctl("expire"); send()
        seen(text("登入已經失效")); try shot("login-ended")
        signIn()
        XCTAssertEqual(seen(web.textFields["費用名稱"]).value as? String, title)
        send(); seen(text(title)); XCTAssertEqual(rows(title), "1")
        back(); signOut()
    }

    // MARK: - 成員 and 帳本設定

    func openMembers() { openApp(); open("京都五天"); seen(text("位臨時成員")).tap() }

    func testShare() throws {
        openMembers()
        let invite = seen(text("傳送邀請連結")); nothingOnTop()
        try shot("members")
        inTheSafeArea(seen(text("林小華")), text("設定管理者"))
        invite.tap(); seen(sheet); try shot("share")
        closeSheet()
        XCTAssertFalse(text("現在打不開分享選單").exists, "said to have failed")
        try shot("share-cancelled")
        // Still answers afterwards
        invite.tap(); seen(sheet); closeSheet()
    }

    /// The iPhone refuses, and the page shows the link. Only with an app whose page hands over no usable
    /// link: in its public/assets/*.js, `.share({url:` changed to `.share({nothing:`, and signed again.
    func testShareRefused() throws {
        try XCTSkipUnless(env["SHARE_REFUSED"] != nil, "needs the changed app")
        openMembers()
        seen(text("傳送邀請連結")).tap()
        seen(text("現在打不開分享選單"))
        XCTAssertFalse(sheet.exists)
        let link = web.textFields.matching(NSPredicate(format: "value CONTAINS '/join/'")).firstMatch
        XCTAssertTrue(seen(link).isHittable); try shot("share-not-opened")
    }

    func testAddMember() throws {
        openMembers()
        seen(text("新增臨時成員")).tap()
        let name = seen(web.textFields["名字"])
        if !app.keyboards.firstMatch.waitForExistence(timeout: 3) { name.tap() }
        aboveTheKeyboard(name)
        try shot("member-add-keyboard")
    }

    func testTripSettings() throws {
        openApp(); open("京都五天")
        openTripSettings(); nothingOnTop()
        let name = seen(web.textFields.firstMatch), remove = seen(text("刪除帳本"))
        try shot("settings")
        XCTAssertGreaterThanOrEqual(name.frame.minY, bar.frame.maxY, "under the bar")
        name.tap(); aboveTheKeyboard(name); try shot("settings-keyboard")
        back(); seen(text("費用明細")); openTripSettings()
        let rate = seen(web.textFields.matching(NSPredicate(format: "label ENDSWITH '='")).firstMatch)
        scroll(to: rate)
        rate.tap(); aboveTheKeyboard(rate); try shot("settings-rate-keyboard")
        back(); seen(text("費用明細")); openTripSettings()
        seen(remove)
        inTheSafeArea(seen(web.textFields.firstMatch), remove); try shot("settings-end")
    }

    /// Down from just below the bar, as far as a finger goes
    func pull() {
        let top = bar.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1)).withOffset(CGVector(dx: 0, dy: 40))
        top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: 400)))
    }

    /// What was recorded elsewhere is there, and no room is left above the page. Nothing moves under a form.
    func testPullDown() throws {
        openApp(); open("室友日常")
        let heading = seen(text("費用明細")), before = heading.frame.minY
        ctl("add/" + "別處記的".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!)
        XCTAssertFalse(text("別處記的").exists, "there before it was pulled")
        pull(); seen(text("別處記的"))
        let back = expectation(for: NSPredicate { _, _ in abs(heading.frame.minY - before) < 1 }, evaluatedWith: nil)
        wait(for: [back], timeout: 25); try shot("pulled")
        seen(text("記一筆")).tap()
        let field = seen(web.textFields.firstMatch), place = field.frame.minY
        pull()
        // The page gives way a little and springs back; what stays lower for longer was pulled down
        let still = expectation(for: NSPredicate { _, _ in abs(field.frame.minY - place) < 1 }, evaluatedWith: nil)
        still.expectationDescription = "the form is where it was"
        wait(for: [still], timeout: 5); try shot("pulled-under-a-form")
    }

    // MARK: - Pictures for the store

    /// Started by screenshots.mjs, and skipped in every other run
    func testStorePictures() throws {
        try XCTSkipUnless(env["STORE"] != nil, "only for the pictures of the store")
        openApp(); try shot("1-ledgers")
        open("京都五天"); try shot("2-ledger")
        fill("晚餐"); try shot("3-record")
        // Started anew instead of closing the form with something in it
        openApp(); open("京都五天")
        seen(text("看結算")).tap(); seen(app.navigationBars["結算"]); try shot("4-balance"); back()
        seen(text("位臨時成員")).tap(); seen(text("傳送邀請連結")); try shot("5-members")
        ctl("off")
        app.terminate(); app.launch()
        seen(text("現在連不上。這是")); try shot("6-offline")
        ctl("on")
    }
}
