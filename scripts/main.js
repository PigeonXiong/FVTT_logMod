import { MODULE_ID } from "./constants.js";
import { registerSettings, canUseRecorder } from "./settings.js";
import { Recorder } from "./recorder.js";
import {
  registerLayer, registerUI, registerKeybindings, refreshControls, checkSavedBuffer, exportSession, io
} from "./ui.js";
import { exportWorldSnapshot, buildWorldSnapshot } from "./world-snapshot.js";

const recorder = new Recorder();

Hooks.once("init", () => {
  registerSettings({
    onAccessChange: () => {
      if ( !canUseRecorder() && recorder.isRecording ) recorder.stop("disabled");
      refreshControls();
    }
  });
  registerLayer();
  registerUI(recorder);
  registerKeybindings(recorder);
  const mod = game.modules.get(MODULE_ID);
  if ( mod ) {
    mod.api = {
      recorder,
      exportSession: () => exportSession(recorder),
      exportWorldSnapshot,
      buildWorldSnapshot,
      io
    };
  }
});

Hooks.once("ready", () => {
  recorder.registerHooks();
  checkSavedBuffer(recorder);
});

// Save whatever is pending if the page is about to go away.
window.addEventListener("pagehide", () => recorder.saveNow());
