import { MODULE_ID } from "./constants.js";
import { registerSettings, canUseRecorder } from "./settings.js";
import { Recorder } from "./recorder.js";
import { registerLayer, registerUI, refreshControls } from "./ui.js";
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
  const mod = game.modules.get(MODULE_ID);
  if ( mod ) mod.api = { recorder, exportWorldSnapshot, buildWorldSnapshot };
});

Hooks.once("ready", () => {
  recorder.registerHooks();
});
