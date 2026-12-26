import { useState } from "react";
import { createRoot } from "react-dom/client";

import { CanvasVersionCompareModal } from "@/components/canvas/canvas-version-compare-modal";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

function version(id: string, name: string, primary = false): CanvasNodeData {
    return {
        id,
        title: name,
        type: CanvasNodeType.Video,
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata: { versionOfNodeId: "a", versionPrimary: primary, versionLabel: id, content: `/${id}.webm` },
    };
}

function Fixture() {
    const [open, setOpen] = useState(true);
    const [versions, setVersions] = useState([version("a", "短片"), version("b", "主片", true), version("c", "备用")]);
    return (
        <>
            <button onClick={() => setOpen(true)}>打开列表</button>
            {open && (
                <CanvasVersionCompareModal
                    open
                    versions={versions}
                    onClose={() => setOpen(false)}
                    onFocus={() => setOpen(false)}
                    onSetPrimary={(id) => setVersions(versions.map((node) => ({ ...node, metadata: { ...node.metadata, versionPrimary: node.id === id } })))}
                />
            )}
        </>
    );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
