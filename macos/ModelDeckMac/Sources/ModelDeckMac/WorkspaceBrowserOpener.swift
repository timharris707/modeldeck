import AppKit
import Foundation
import ModelDeckMacCore

/// Opens a page in the person's browser. The live half of the `BrowserOpening`
/// seam lives in the app target only, so Core tests never open one.
struct WorkspaceBrowserOpener: BrowserOpening {
    func open(_ url: URL) {
        NSWorkspace.shared.open(url)
    }
}
