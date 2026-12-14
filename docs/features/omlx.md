# oMLX on Apple Silicon

In **Models → Runtimes → oMLX**, select **Install** to download
[oMLX 0.8.5](https://github.com/jundot/omlx/releases/tag/v0.8.5). Use **Start**
and **Stop** to manage the private, loopback-only server. Stop it before
selecting **Update**. **Uninstall** stops the managed server and removes its
app bundles. Models, settings, SSD cache and provider presets stay available
for reinstall.

PortOS uses the release's checksum-pinned and developer-signed macOS 15 or
26/27 app bundle and its embedded headless CLI. It does not run pip, Homebrew,
or a remote shell installer. The checked macOS 26/27 bundle ships FastAPI
0.165.1 and OpenTelemetry API 1.45.3; letting pip independently resolve the
OpenTelemetry API can make FastAPI fail even at `/health`. PortOS checks
`/health` with isolated, empty state before it selects the new bundle, so a
bad dependency combination leaves the previous selected release intact.

The OpenAI-compatible endpoint is `http://127.0.0.1:8003/v1`. Add an
OpenAI-compatible provider pointing there after adding a compatible MLX model.
Place each complete model in its own subdirectory of
`data/cache/runtimes/omlx/state/models`; the bundled oMLX dashboard (loopback
port 8003, on the same host) can also manage models. PortOS does not download
a model automatically. The engine's settings and SSD cache live in the same
stable `state` directory, outside its versioned app bundle. Updating only
changes which installed bundle is selected; it does not copy or delete the
models, cache or settings. Compatibility with a previously computed prefix
still depends on the model, engine and settings.
