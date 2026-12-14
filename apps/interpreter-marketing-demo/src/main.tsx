import "./standaloneShell";

const surface = new URLSearchParams(window.location.search).get("surface");

async function start(): Promise<void> {
  if (surface === "hosted-model-picker") {
    await import("./surfaces/HostedModelPickerSurface");
    return;
  }

  if (surface === "remote-thread") {
    await import("./surfaces/RemoteThreadViewerSurface");
    return;
  }

  const params = new URLSearchParams(window.location.search);
  if (params.get("demo") === "marketing" && params.get("useCase") === "field-lantern"
      && !surface && !params.has("endpoint")) {
    await import("./field-lantern");
  }
  await import("../../../src/main");
}

void start();
