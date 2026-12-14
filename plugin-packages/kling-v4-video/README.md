# Kling Video 4.0

本插件由 BeefTV 提供，qisiTV 分支维护。该目录是 qisiTV 声明式协议插件源码，适配可灵 AI（Kling AI）新一代 Kling 4.0 与 Kling 4.0 Flash 视频生成接口（Bearer API Key 鉴权、`POST /text-to-video/{{model}}`、`POST /image-to-video/{{model}}`、`POST /omni-video/{{model}}` 与 `GET /tasks?task_ids=...`）。

支持 3–30 秒原生音画同步视频（Flash 3–20 秒）、720p / 1080p / 4K 与 10-bit HDR、首帧/多中间帧/尾帧关键帧控制，以及图片、参考视频、视频编辑、主体库（`elements`）与音色库（`voices`）全能参考。

完整接口见 [docs/interface.md](docs/interface.md)。
