[简体中文](README.md) · [English](README.en.md)

<p align="center">
  <img src="web/public/qisitv-logo.jpg" width="160" alt="qisiTV">
</p>

<h1 align="center">qisiTV</h1>

A local-first AI video workspace based on [BeefTV](https://github.com/glanderness/BeefTV). Organize ideas, reference media, generation results and reusable workflows on a freeform canvas.

This web release integrates BeefTV v2.10.0. A paired local engine lets agents focus canvas nodes, organize storyboard references, and edit the timeline.

## A complete creative workspace

- Generate text, images, video and audio with separately configured qisi API and official LikeAI services.
- Organize media using nodes, connections, selection, zoom and a minimap.
- Refine and reuse results through media tools, workflows and the built-in creative assistant.
- Connect local Agents through MCP with independent client permissions.

See the [feature list](docs/content/docs/overview/features.mdx) and [feature parity design](docs/design/web-feature-parity.md). Model services charge for generation; installing, pairing or creating a project does not itself authorize paid calls.

## Web interface, local execution

Open the website to create a canvas. Until you choose a project folder, drafts are saved in this browser. After folder access is granted, each project stores its canvas and media in its own folder. Connect the optional local engine for the creative assistant, workflows or native media tools.

To move browser projects, choose **本机项目文件夹 → 备份到新文件夹** in desktop Chrome or Edge. Pick an empty folder outside the original directory. Copy the complete backup including hidden files. It includes archived and deleted work. Browser drafts and engine data need separate backups. See the [browser workspace guide](docs/content/docs/backend/browser-workspace.mdx) for setup, billing confirmation and external MCP clients including Antigravity.

The engine reuses the upstream workspace, task queue, assistant host and media APIs. Old browser projects require explicit folder migration and authority transfer; two workspaces are never silently merged. Platform installers, model execution and release behavior still require their respective acceptance checks. See the [Web engine contract and validation boundaries](docs/design/web-engine-contract.md).

## External Agents

For a **browser canvas**, open [qisiTV MCP](https://cheeser.link/qisitv/#/agents) in desktop Chrome or Edge and choose Codex, WorkBuddy or another local MCP client. Copy the installation instructions into a local Agent once. Start a new conversation, paste the connection instructions and open the link the Agent returns. Choose a dedicated project folder and confirm the connection. Try the sample text-node prompt with `qisitv-web` before using a generation model. Open the save status at the top of the canvas to disconnect.

For a **local engine project**, choose **本机引擎 MCP 设置** at the bottom of the qisiTV MCP page. Generate a scoped `qisitv` configuration and merge it into the existing client configuration. The Agent and engine must run on the same computer.

`qisitv-connect open` starts and pairs the engine without requiring MCP first. In native engine mode, the older `qisitv-web` MCP is only a startup, pairing and session-discovery helper. Its old canvas tools refuse writes and direct users to the native `qisitv` configuration.

<details>
<summary>Moving a browser project to the local engine</summary>

1. Disable the old `qisitv-web` connection in each Agent client you used, and close any terminal running the old connector manually.
2. Wait about 30 seconds for the old service to exit. After an abnormal exit, this may take about 75 seconds.
3. Open the new qisiTV local engine and follow the website's connection prompts.
4. Select your Agent in the local engine MCP settings and follow its instructions to configure the new `qisitv` connection.

</details>

## Local development

Requires Bun and Go 1.26. Clone this repository:

```bash
git clone https://github.com/wyuzhi/qisiTV.git
cd qisiTV
```

Run the backend with an explicitly isolated data directory, then run Vite in another terminal:

```bash
cd backend
CANVAS_BACKEND_ADDR=127.0.0.1:8080 \
CANVAS_BACKEND_DATA_DIR=../.local/project-workbench-debug \
go run ./cmd/server
```

```bash
cd web
bun install --frozen-lockfile
bun run dev
```

The frontend at localhost:3000 proxies API calls to the local backend. See [Quick Start](QUICKSTART.md) and the [engine contract](docs/design/web-engine-contract.md) for the separate native-engine architecture and packaging requirements.

## Security and license

Keep workspace APIs on loopback. Do not commit API keys, cookies, databases or local configuration. See [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

Licenses have different scopes. Historical MIT content and independent qisiTV contributions retain their applicable MIT terms. New upstream content retains the [BeefTV Source Available License 1.0](licenses/BeefTV-Source-Available-1.0.txt); the complete repository must not be presented as MIT. Hosted use of covered content requires the applicable authorization. See [LICENSE](LICENSE), [NOTICE](NOTICE) and the [upstream synchronization record](docs/upstream-sync-20261024.md).
