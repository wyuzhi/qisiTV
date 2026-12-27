import { ConfigProvider } from "antd";
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";

import { lazyCanvasDialog } from "../../src/components/canvas/lazy-canvas-tool";
import { CanvasProjectMediaDialogs } from "../../src/pages/canvas/canvas-project-media-dialogs";
import { CanvasNodeType, type CanvasNodeData } from "../../src/types/canvas";

let calls = 0;
type Props = { onClose: () => void; caption: string };
function Loaded({ caption, onClose }: Props) {
    return <button onClick={onClose}>已打开 {caption}</button>;
}

const Probe = lazyCanvasDialog("审片", async () => {
    const attempt = ++calls;
    document.body.dataset.calls = String(attempt);
    const response = await fetch("/module");
    if (!response.ok) throw new Error("private details");
    return Loaded;
});
const Preview = lazyCanvasDialog<{ onCancel: () => void }>("预览", async () => {
    throw new Error("private details");
});

function image(id: string): CanvasNodeData {
    return { id, type: CanvasNodeType.Image, metadata: { storageKey: id } } as CanvasNodeData;
}

function Fixture() {
    const [open, setOpen] = useState("");
    const [text, setText] = useState("保留文本");
    const [source, setSource] = useState<CanvasNodeData | null>(null);
    const [confirmed, setConfirmed] = useState("");
    const close = () => setOpen("");
    return (
        <ConfigProvider theme={{ token: { motion: false } }} button={{ autoInsertSpace: false }}>
            <input aria-label="原稿" value={text} onChange={e => setText(e.target.value)} />
            <button onClick={() => setOpen("probe")}>打开工具</button>
            <button onClick={() => setOpen("preview")}>打开预览</button>
            {open === "probe" && <Probe onClose={close} caption={text} />}
            {open === "preview" && <Preview onCancel={close} />}
            {["missing", "invalid", "slow", "square", "wide", "large"].map(id => (
                <button key={id} onClick={() => setSource(image(id))}>{id}</button>
            ))}
            <CanvasProjectMediaDialogs
                upscaleNode={source}
                onCloseUpscale={() => setSource(null)}
                onUpscale={(node, params) => setConfirmed(node.id + "/" + params.targetLongEdge)}
            />
            <div data-result>{confirmed}</div>
        </ConfigProvider>
    );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Fixture /></StrictMode>);
