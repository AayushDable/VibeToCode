'use strict';
// The Agent Observer sidebar. The sidebar icon only exists while the observer is on (a
// "when" context key in package.json), so it is a debug mode you switch on and off rather
// than something that sits in the activity bar all the time.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VIEW_ID = 'vibetocode.observer';
const CONTEXT_KEY = 'vibetocode.observerOn';

function createObserverView(ctx, obs, getState) {
  let view = null;
  let enabled = false;
  let item = null;

  const post = (m) => {
    if (!view) return;
    try {
      view.webview.postMessage(m);
    } catch (e) {
      /* the view was disposed between the check and the call */
    }
  };
  const pushState = () => post({ t: 'state', state: getState() });

  // Everything the recorder reports goes to the view. A finished request also refreshes the
  // "Right now" panel (memory, snapshots), which is what changed because of it.
  obs.subscribe((m) => {
    post(m);
    if (m.t === 'run' && m.run.status !== 'running') pushState();
    if (m.t === 'cleared' || m.t === 'recording') {
      pushState();
      paintStatus();
    }
  });

  function paintStatus() {
    if (!vscode.window.createStatusBarItem) return;
    if (!enabled) {
      if (item) item.hide();
      return;
    }
    if (!item) {
      item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 950);
      item.command = 'vibetocode.openObserver';
    }
    // Always visible while the observer is on, because it is storing your prompts and code.
    item.text = obs.recording ? '$(eye) Observing' : '$(eye-closed) Observer paused';
    item.tooltip = obs.recording
      ? 'VibeToCode Agent Observer is recording requests, including your code and the model replies, in memory. Click to open it.'
      : 'VibeToCode Agent Observer is paused. Click to open it.';
    item.show();
  }

  // Page text lives in media/observer.html; only the nonce is filled in.
  function html() {
    const nonce = crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
    const file = path.join(ctx.extensionPath || __dirname, 'media', 'observer.html');
    return fs.readFileSync(file, 'utf8').split('{{nonce}}').join(nonce);
  }

  async function handle(m) {
    if (!m || typeof m.type !== 'string') return;
    switch (m.type) {
      case 'ready':
        post({ t: 'init', recording: obs.recording, runs: obs.snapshot(), state: getState() });
        break;
      case 'toggle':
        obs.setRecording(!obs.recording);
        break;
      case 'clear':
        obs.clear();
        break;
      case 'ctx':
        if (Number.isInteger(m.run) && Number.isInteger(m.ev)) post({ t: 'ctx', run: m.run, ev: m.ev, messages: obs.getContext(m.run, m.ev) });
        break;
      case 'copyText':
        if (typeof m.text === 'string') await vscode.env.clipboard.writeText(m.text);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(obs.toMarkdown());
        vscode.window.showInformationMessage('VibeToCode: log copied.');
        break;
      case 'open': {
        const doc = await vscode.workspace.openTextDocument({ content: obs.toMarkdown(), language: 'markdown' });
        await vscode.window.showTextDocument(doc, { preview: false });
        break;
      }
    }
  }

  const provider = {
    resolveWebviewView(v) {
      view = v;
      v.webview.options = { enableScripts: true, localResourceRoots: [] };
      v.webview.html = html();
      v.webview.onDidReceiveMessage(handle);
      v.onDidDispose(() => {
        if (view === v) view = null;
      });
    }
  };

  return {
    provider,
    pushState,
    get enabled() {
      return enabled;
    },
    // Turn the observer on: start recording, show the sidebar icon, bring the view up.
    async open() {
      enabled = true;
      obs.setRecording(true);
      await vscode.commands.executeCommand('setContext', CONTEXT_KEY, true);
      paintStatus();
      try {
        await vscode.commands.executeCommand(VIEW_ID + '.focus');
      } catch (e) {
        await vscode.commands.executeCommand('workbench.view.extension.vibetocode-observer');
      }
    },
    // Turn it off: stop recording, drop what was recorded, hide the icon.
    async close() {
      enabled = false;
      obs.setRecording(false);
      obs.clear();
      await vscode.commands.executeCommand('setContext', CONTEXT_KEY, false);
      paintStatus();
    },
    dispose() {
      if (item) item.dispose();
    }
  };
}

module.exports = { createObserverView, VIEW_ID };
