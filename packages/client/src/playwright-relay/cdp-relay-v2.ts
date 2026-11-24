/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Adapted from Playwright `packages/playwright-core/src/tools/mcp/cdpRelayV2.ts`
 * at revision deda92d15e7d771aacaae47eb2b6e47a562c30ff.
 */

import { BrowserModel, type SendCommand, type SendToCDPClient, type TabLink } from "./browser-model.js";
import { createDeferred } from "./deferred.js";
import type { ExtensionEventsV2 } from "./protocol.js";

export class ExtensionProtocolV2 {
  private _model: BrowserModel;
  private _ready = createDeferred<void>();

  private _log: (message: string) => void;

  constructor(sendCommand: SendCommand, log: (message: string) => void = () => {}) {
    this._model = new BrowserModel(sendCommand, log);
    this._log = log;
  }

  tabLink(tabId: number): TabLink | undefined {
    return this._model.tabLink(tabId);
  }

  retryAttach(tabId: number): Promise<TabLink | undefined> {
    return this._model.retryAttach(tabId);
  }

  refreshAttach(tabId: number): Promise<TabLink | undefined> {
    return this._model.refreshAttach(tabId);
  }

  closeTab(tabId: number): Promise<void> {
    return this._model.closeTab(tabId);
  }

  onTabLinkChange(listener: (tabId: number, link: TabLink) => void): void {
    this._model.onTabLinkChange(listener);
  }

  adoptTabs(tabs: Array<{ tabId: number; targetId: string }>): Promise<void> {
    return this._model.adoptTabs(tabs);
  }

  ready(): Promise<void> {
    return this._ready.promise;
  }

  tabIdForTarget(targetId: string): number | undefined {
    return this._model.tabIdForTarget(targetId);
  }

  connectOverCDP(sendToCDPClient: SendToCDPClient): void {
    this._model.connectOverCDP(sendToCDPClient);
  }

  onExtensionDisconnect(reason: string): void {
    if (!this._ready.isDone()) {
      this._ready.reject(new Error(`Extension disconnected before initialization: ${reason}`));
    }
  }

  handleExtensionEvent(method: string, params: any): void {
    switch (method) {
      case "chrome.debugger.onEvent": {
        const [source, cdpMethod, cdpParams] = params as ExtensionEventsV2["chrome.debugger.onEvent"]["params"];
        this._model.onDebuggerEvent(source, cdpMethod, cdpParams);
        break;
      }
      case "chrome.debugger.onDetach": {
        const [source, reason] = params as ExtensionEventsV2["chrome.debugger.onDetach"]["params"];
        this._log(`debugger detached from tab ${source.tabId ?? "?"}: ${reason}`);
        this._model.onDebuggerDetach(source);
        break;
      }
      case "chrome.tabs.onCreated": {
        const [tab] = params as ExtensionEventsV2["chrome.tabs.onCreated"]["params"];
        this._model.onTabCreated(tab);
        break;
      }
      case "chrome.tabs.onRemoved": {
        const [tabId] = params as ExtensionEventsV2["chrome.tabs.onRemoved"]["params"];
        this._model.onTabRemoved(tabId);
        break;
      }
      case "extension.initialized": {
        this._ready.resolve();
        break;
      }
    }
  }

  async handleCDPCommand(
    method: string,
    params: any,
    sessionId: string | undefined
  ): Promise<{ result: any } | undefined> {
    switch (method) {
      case "Target.getBrowserContexts":
        return { result: { browserContextIds: [] } };
      case "Target.setDiscoverTargets":
        // Tab discovery arrives through chrome.tabs events; there is no
        // browser-wide debugger target on the extension transport.
        return { result: {} };
      case "Target.setAutoAttach": {
        if (sessionId) return undefined;
        await this._model.enableAutoAttach();
        return { result: {} };
      }
      case "Target.createTarget":
        // The host keeps the token-approved connect page as its lease anchor.
        // Closing it here would make each newly created tab active and force a
        // focus-stealing extension reconnection after ordinary call cleanup.
        return {
          result: await this._model.createTarget(
            params?.url,
            params?.background === true
          ),
        };
      case "Target.closeTarget":
        return { result: await this._model.closeTarget(params?.targetId) };
      case "Target.getTargetInfo":
        return { result: this._model.getTargetInfo(sessionId) };
    }
    return undefined;
  }

  async forwardToExtension(method: string, params: any, sessionId: string | undefined): Promise<any> {
    if (!sessionId) return await this._model.sendBrowserCommand(method, params);
    return await this._model.sendCommand(sessionId, method, params);
  }
}
