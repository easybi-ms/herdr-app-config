// Herdr already sounds "done" when you aren't looking; this covers the case you are,
// where Herdr's status goes straight from working to idle.
import { View, div } from "gpui-kit";
import { agents, playSound, readTextFile, appHome } from "herdr";

async function alwaysSoundEnabled() {
  try {
    const sounds = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}").sounds ?? {};
    return sounds.enabled !== false && sounds.always === true;
  } catch {
    return false;
  }
}

export default class DoneSound extends View {
  init(_props, cx) {
    this.lastStatus = {};
    cx.timer.every(500, (cx) => this.check(cx));
  }

  check(cx) {
    const finishedWhileLooking = [];
    for (const agent of agents()) {
      const was = this.lastStatus[agent.address];
      if (was === "working" && agent.status === "idle") finishedWhileLooking.push(agent);
      this.lastStatus[agent.address] = agent.status;
    }
    if (!finishedWhileLooking.length) return;
    cx.spawn(async () => {
      if (await alwaysSoundEnabled()) playSound("done");
    });
  }

  render() {
    return div();
  }
}
