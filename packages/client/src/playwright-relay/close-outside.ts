import { execFile } from "node:child_process";

/**
 * Close a Chrome tab the extension will not let this client touch: a tab from
 * an earlier connection, which the extension releases when that connection
 * ends and never hands to the next one. Chrome's AppleScript tab ids are the
 * extension's tab ids. Only on macOS, and only while Chrome is running; the
 * first use asks the user to let the calling app control Chrome.
 */
export type CloseOutside = (tabId: number) => Promise<"closed" | "none" | "unsupported">;

const SCRIPT = `on run argv
  set wanted to item 1 of argv
  if application "Google Chrome" is not running then return "none"
  tell application "Google Chrome"
    repeat with w in windows
      repeat with t in (tabs of w)
        if (id of t as text) is wanted then
          close t
          return "closed"
        end if
      end repeat
    end repeat
  end tell
  return "none"
end run`;

export const closeOutsideChrome: CloseOutside = (tabId) => {
  if (process.platform !== "darwin") return Promise.resolve("unsupported");
  return new Promise((resolve, reject) => {
    execFile("osascript", ["-e", SCRIPT, String(tabId)], { timeout: 15_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout.trim() === "closed" ? "closed" : "none");
    });
  });
};
