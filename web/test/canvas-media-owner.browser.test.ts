import { resolve } from "node:path";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "playwright";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
const root = resolve(import.meta.dir, "../src") + "/";
const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const step = "const step=(name,value)=>window.__mediaTest.step(name,value);";
const uploaded = JSON.stringify({ dataUrl: image, url: image, storageKey: "resource:fixture-result", width: 320, height: 180, durationMs: 1000 });
const mocks: Record<string, string> = {
    "@/services/image-storage": `${step} export const uploadImage=async()=>step('uploadImage',${uploaded}); export const resolveImageUrl=async()=>step('resolveImageUrl',${JSON.stringify(image)}); export const getImageBlob=async()=>null;`,
    "@/services/file-storage": `${step} export const uploadMediaFile=async()=>step('uploadMediaFile',${uploaded}); export const resolveMediaUrl=async()=>step('resolveMediaUrl','fixture-video'); export const getMediaBlob=async()=>null;`,
    "@/services/api/video": `${step} export const storeGeneratedVideo=async()=>step('storeGeneratedVideo',${uploaded});`,
    "@/lib/canvas/canvas-image-data": `${step} export const cropDataUrl=async()=>step('cropDataUrl',${JSON.stringify(image)}); export const upscaleDataUrl=async()=>step('upscaleDataUrl',${JSON.stringify(image)}); export const splitDataUrl=async()=>step('splitDataUrl',[{row:0,column:0,dataUrl:${JSON.stringify(image)}},{row:0,column:1,dataUrl:${JSON.stringify(image)}}]);`,
    "@/services/video-resource-derive": `${step} export const NATIVE_FFMPEG_REQUIRED_MESSAGE='native'; export const canUseNativeVideoEditTools=()=>true; export const canDeriveNodeViaBackend=()=>true; export const deriveNodeVideoFramesViaBackend=async()=>null; export const deriveNodeSeparatedAudioViaBackend=async()=>step('deriveNodeSeparatedAudioViaBackend',{audio:${uploaded},mutedVideo:${uploaded},durationMs:1000}); export const deriveNodeCroppedVideoViaBackend=async()=>step('deriveNodeCroppedVideoViaBackend',${uploaded}); export const deriveNodeTrimmedVideosViaBackend=async(_node,ranges)=>step('deriveNodeTrimmedVideosViaBackend',{videos:(ranges||[]).map(()=>(${uploaded})),durationMs:1000}); export const deriveMergedVideosViaBackend=async()=>step('deriveMergedVideosViaBackend',${uploaded});`,
    "@/lib/canvas/canvas-video-frame": `${step} export const captureVideoFrames=async()=>step('captureVideoFrames',{frames:[{timeMs:0,blob:new Blob(['fixture'])}],failures:[]}); export const resolveVideoFramePresetTimeMs=()=>0;`,
    "@/lib/canvas/canvas-color-grade": `${step} export * from ${JSON.stringify(root + "lib/canvas/canvas-color-grade.ts")}; export const renderColorGradedBlob=async()=>step("renderColorGradedBlob",{blob:new Blob(["fixture"])});`,
    "@/lib/canvas/canvas-media-persist": "export async function persistOwnedCanvasMediaNodes(payload){window.__mediaTest.saved=payload;window.__mediaTest.persisted++;return true;}",
    "@/lib/canvas/canvas-project-generation": `${step} export * from ${JSON.stringify(root + "lib/canvas/canvas-project-generation.ts")}; export const buildGenerationConfig=(config)=>({...config,...window.__mediaTest?.config}); export const buildImageGenerationMetadata=()=>({}); export const nodeReferenceImage=()=>({id:'source',dataUrl:${JSON.stringify(image)}}); export async function runBackendCanvasGenerationTask(input){window.__mediaTest.requests??=[];window.__mediaTest.requests.push({model:input.config.model,count:input.config.count,referenceCount:input.referenceImages.length,mask:!!input.mask,maskDataUrl:input.mask?.dataUrl,maskStorageKey:input.mask?.storageKey,metadata:input.metadata});const fallback={images:Array.from({length:Number(input.config.count)||1},()=>({dataUrl:${JSON.stringify(image)}}))};const value=await step('createTask',window.__mediaTest?.taskResult||fallback);input.onTaskCreated?.({id:'original-task',inputJson:JSON.stringify({mode:'image',metadata:input.metadata})});return value;}`,
    "@/lib/model-capabilities": `export * from ${JSON.stringify(root + "lib/model-capabilities.ts")}; export const modelCapabilityConfigFor=()=>({image:window.__mediaTest?.profile||{references:{maskSupported:true,maxImages:16},size:{parameter:'size',values:['1024x1024'],default:'1024x1024',allowCustom:true},quality:{supported:true,values:['high'],default:'high'},transparentBackground:{supported:false,default:false},maxOutputs:8}});`,
    "@/lib/model-selection": "export const defaultImageParamsForModel=()=>({size:'1024x1024',quality:'high',transparentBackground:'false'}); export const resolveMaskEditModel=(c,requested)=>requested||c?.imageModel||c?.model||''; export const normalizeMaskEditQuality=(q)=>q||'high'; export const normalizeMaskEditSize=(s)=>s||'1024x1024';",
    "@/stores/use-config-store": "export const defaultConfig={model:'fixture-model',imageModel:'fixture-model',count:'1',quality:'high',size:'1024x1024'}; export const useEffectiveConfig=()=>({...defaultConfig,...window.__mediaTest?.config}); export const useConfigStore=(select)=>select({isAiConfigReady:()=>true}); export const resolveModelRequestConfig=()=>({interfaceType:'openai-image'});",
    "@/lib/canvas/canvas-emotion": `${step} export * from ${JSON.stringify(root + "lib/canvas/canvas-emotion.ts")}; export const compositeEmotionImage=async()=>step('compositeEmotionImage',${JSON.stringify(image)});`,
};

beforeAll(async () => {
    const build = await Bun.build({ entrypoints: [import.meta.dir + "/fixtures/canvas-media-owner-harness.tsx"], target: "browser", define: { "import.meta.env.DEV": "false", "import.meta.env.PROD": "true", "import.meta.env.MODE": '"production"', "import.meta.env.VITE_CANVAS_LOCAL_MODE": '"true"', "import.meta.env.VITE_CANVAS_BACKEND_URL": '"/api"', "process.env.NODE_ENV": '"production"' }, plugins: [{ name: "media-boundaries", setup(builder) {
        builder.onResolve({ filter: /^@\// }, args => {
            if (/\/use-canvas-(?:media|video|image)-tools\.ts$/.test(args.importer) && mocks[args.path]) return { path: args.path, namespace: "media-boundary" };
            return { path: Bun.resolveSync("../src/" + args.path.slice(2), import.meta.dir) };
        });
        builder.onLoad({ filter: /.*/, namespace: "media-boundary" }, args => ({ contents: mocks[args.path], loader: "js" }));
        builder.onResolve({ filter: /\?url$/ }, args => ({ path: args.path, namespace: "fixture-asset-url" }));
        builder.onLoad({ filter: /.*/, namespace: "fixture-asset-url" }, () => ({ contents: "export default '/fixture-media-codec';", loader: "js" }));
        builder.onLoad({ filter: /\.(css|svg|png|jpe?g|gif|webp|woff2?)$/ }, () => ({ contents: "export default ''", loader: "js" }));
    } }] });
    if (!build.success) throw new Error(build.logs.join("\n"));
    const script = await build.outputs[0]!.text();
    server = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === "/harness.js"
        ? new Response(script, { headers: { "Content-Type": "application/javascript" } })
        : new Response('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/harness.js"></script>', { headers: { "Content-Type": "text/html; charset=utf-8" } }) });
    browser = await chromium.launch({ headless: true });
});
afterAll(async () => { await browser?.close(); server?.stop(true); });

const tools = ["cropImageNode", "cropVideoNode", "saveAnnotatedImageNode", "extractVideoFrames", "confirmInlineVideoTrim", "confirmInlineVideoSplit", "extractAudioFromVideo", "mergeVideosByIds", "addPanoramaCaptureNode", "splitImageNode", "maskEditImageNode", "upscaleImageNode", "generateAngleNode", "generateEmotionNode"];

for (const scenario of [
    { name: "native-mask", native: true, outputs: 1, tool: "maskEditImageNode" },
    { name: "local-fusion", native: false, outputs: 1, tool: "maskEditImageNode" },
    { name: "fixed-four", native: false, outputs: 4, tool: "maskEditImageNode" },
    { name: "single-reference-expression", native: false, outputs: 4, tool: "generateEmotionNode" },
    { name: "fixed-four-angle", native: false, outputs: 4, tool: "generateAngleNode" },
]) {
    test(`image editing preserves model and every output: ${scenario.name}`, async () => {
        const page = await browser.newPage();
        try {
            await page.goto(server.url.toString());
            await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
            await page.evaluate((scenario) => {
                const fixture = (window as any).__mediaTest;
                fixture.config = { model: "selected-image-model", imageModel: "selected-image-model" };
                fixture.profile = {
                    references: { maskSupported: scenario.native, maxImages: 1 },
                    size: { parameter: "size", values: ["1024x1024"], default: "1024x1024", allowCustom: true },
                    quality: { supported: false, values: [], default: "auto" },
                    transparentBackground: { supported: false, default: false },
                    maxOutputs: scenario.outputs, fixedOutputs: scenario.outputs === 4 ? 4 : undefined,
                };
                fixture.start(scenario.tool);
            }, scenario);
            await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
            await page.evaluate(() => (window as any).__mediaTest.release?.());
            await page.waitForFunction(() => (window as any).__mediaTest.done);
            const result = await page.evaluate(() => (window as any).__mediaTest.snapshot());
            expect(result.error).toBeNull();
            expect(result.requests).toHaveLength(1);
            const request = result.requests[0];
            expect(request.model).toBe("selected-image-model");
            expect(request.count).toBe(String(scenario.outputs));
            expect(request.referenceCount).toBe(1);
            expect(request.metadata.outputNodeIds).toHaveLength(scenario.outputs);
            expect(request.mask).toBe(scenario.tool !== "generateAngleNode");
            expect(request.metadata.edit).toBe(scenario.tool === "generateEmotionNode" ? "emotion" : scenario.tool === "generateAngleNode" ? "angle" : "mask");
            expect(request.metadata.maskEditMode).toBe(!scenario.native && scenario.tool !== "generateAngleNode" ? "local-composite" : undefined);
            const outputs = result.nodes.filter((node: any) => request.metadata.outputNodeIds.includes(node.id));
            expect(outputs).toHaveLength(scenario.outputs);
            expect(outputs.map((node: any) => node.metadata.taskOutputIndex)).toEqual(Array.from({ length: scenario.outputs }, (_, index) => index));
            expect(outputs.every((node: any) => node.metadata.status === "success")).toBe(true);
            expect(outputs.every((node: any) => node.metadata.taskId === "original-task")).toBe(true);
            if (scenario.tool === "maskEditImageNode") {
                expect(request.maskStorageKey).toBe("resource:fixture-result");
                expect(request.maskDataUrl).toBe("");
                expect(outputs.every((node: any) => node.metadata.maskEdit?.sourceNodeId === "n0" && node.metadata.maskEdit?.maskStorageKey === "resource:fixture-result")).toBe(true);
            }
            if (scenario.tool === "generateEmotionNode") {
                expect(outputs.every((node: any) => node.title.startsWith("Actor · Smile · "))).toBe(true);
                expect(outputs.every((node: any) => node.metadata.emotionEdit?.fullImage === true && node.metadata.emotionEdit?.sourceNodeId === "n0")).toBe(true);
                const maskAlphas = await page.evaluate(async (maskUrl: string) => {
                    const img = new Image();
                    img.src = maskUrl;
                    await img.decode();
                    const canvas = document.createElement("canvas");
                    canvas.width = img.width;
                    canvas.height = img.height;
                    const ctx = canvas.getContext("2d")!;
                    ctx.drawImage(img, 0, 0);
                    const data = ctx.getImageData(0, 0, img.width, img.height).data;
                    let transparent = 0, feathered = 0, opaque = 0;
                    for (let i = 3; i < data.length; i += 4) {
                        if (data[i] === 0) transparent++;
                        else if (data[i] === 255) opaque++;
                        else feathered++;
                    }
                    return { transparent, feathered, opaque };
                }, request.maskDataUrl);
                expect(maskAlphas.transparent).toBeGreaterThan(0);
                expect(maskAlphas.feathered).toBeGreaterThan(0);
                expect(maskAlphas.opaque).toBeGreaterThan(0);
            }
        } finally { await page.close(); }
    });
}
test("upscaling a storage-only image resolves the original and adds exactly one connected child", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url.toString());
        await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
        await page.evaluate(() => (window as any).__mediaTest.start("upscaleImageNode", 1, { storageOnly: true }));
        await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
        await page.evaluate(() => (window as any).__mediaTest.release?.());
        await page.waitForFunction(() => (window as any).__mediaTest.done);
        await page.waitForFunction(() => (window as any).__mediaTest.snapshot().connections.length > 0);
        const result = await page.evaluate(() => (window as any).__mediaTest.snapshot());
        expect(result.error).toBeNull();
        expect(result.calls.slice(0, 3)).toEqual(["resolveImageUrl", "upscaleDataUrl", "uploadImage"]);
        const children = result.nodes.filter((node: any) => node.id !== "n0" && node.id !== "n1");
        expect(children.length).toBe(1);
        expect(result.connections.filter((link: any) => link.fromNodeId === "n0" && link.toNodeId === children[0].id).length).toBe(1);
    } finally { await page.close(); }
});

test("image editing reuses backend storageKey and accepts url-only outputs without re-uploading", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url.toString());
        await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
        await page.evaluate(() => {
            const fixture = (window as any).__mediaTest;
            fixture.taskResult = { images: [{ url: "/api/resources/backend-owned/file", storageKey: "resource:backend-owned", width: 512, height: 512 }] };
            fixture.start("generateAngleNode");
        });
        await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
        await page.evaluate(() => (window as any).__mediaTest.release?.());
        await page.waitForFunction(() => (window as any).__mediaTest.done);
        const result = await page.evaluate(() => (window as any).__mediaTest.snapshot());
        expect(result.error).toBeNull();
        expect(result.calls).toContain("resolveImageUrl");
        expect(result.calls).not.toContain("uploadImage");
        const created = result.nodes.find((node: any) => node.id !== "n0" && node.id !== "n1");
        expect(created?.metadata?.storageKey).toBe("resource:backend-owned");
    } finally { await page.close(); }
});
test("generateAngleNode accepts storageKey-only nodes and angle/emotion editors stay open when validation rejects", async () => {
    const page = await browser.newPage();
    try {
        await page.goto(server.url.toString());
        await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
        await page.evaluate(() => {
            const fixture = (window as any).__mediaTest;
            fixture.openAngle("n0");
            fixture.openEmotion("n0");
            fixture.profile = {
                references: { maskSupported: false, maxImages: 0 },
                size: { parameter: "size", values: ["1024x1024"], default: "1024x1024", allowCustom: false },
                quality: { supported: false, values: [], default: "auto" },
                transparentBackground: { supported: false, default: false },
                maxOutputs: 1,
            };
        });
        await page.waitForFunction(() => (window as any).__mediaTest.snapshot().angleNodeId === "n0" && (window as any).__mediaTest.snapshot().emotionNodeId === "n0");
        await page.evaluate(() => (window as any).__mediaTest.start("generateAngleNode", 1, { storageOnly: true }));
        await page.waitForFunction(() => (window as any).__mediaTest.done);
        let snap = await page.evaluate(() => (window as any).__mediaTest.snapshot());
        expect(snap.lastResult).toBe(false);
        expect(snap.requests).toHaveLength(0);
        expect(snap.angleNodeId).toBe("n0");

        await page.evaluate(() => {
            const fixture = (window as any).__mediaTest;
            fixture.done = false;
            fixture.start("generateEmotionNode", 1);
        });
        await page.waitForFunction(() => (window as any).__mediaTest.done);
        snap = await page.evaluate(() => (window as any).__mediaTest.snapshot());
        expect(snap.lastResult).toBe(false);
        expect(snap.requests).toHaveLength(0);
        expect(snap.emotionNodeId).toBe("n0");

        await page.evaluate(() => {
            const fixture = (window as any).__mediaTest;
            fixture.done = false;
            fixture.profile = {
                references: { maskSupported: false, maxImages: 1 },
                size: { parameter: "size", values: ["1024x1024"], default: "1024x1024", allowCustom: false },
                quality: { supported: false, values: [], default: "auto" },
                transparentBackground: { supported: false, default: false },
                maxOutputs: 1,
            };
            fixture.start("generateAngleNode", 1, { storageOnly: true });
        });
        await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
        snap = await page.evaluate(() => (window as any).__mediaTest.snapshot());
        expect(snap.angleNodeId).toBeNull();
        expect(snap.requests).toHaveLength(1);
        await page.evaluate(() => (window as any).__mediaTest.release?.());
        await page.waitForFunction(() => (window as any).__mediaTest.done);
    } finally { await page.close(); }
});
for (const replacement of ["delete", "replace"]) {
    test(`extractAudioFromVideo: ${replacement} of its source prevents stale outputs`, async () => {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        try {
            await page.goto(server.url.toString());
            try {
                await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start), undefined, { timeout: 3000 });
            } catch (error) { throw new Error(`${error}\n${errors.join("\n")}`); }
            await page.evaluate(() => (window as any).__mediaTest.start("extractAudioFromVideo"));
            await page.waitForFunction(() => Boolean((window as any).__mediaTest.release));
            await page.evaluate(mode => (window as any).__mediaTest.changeSource(mode), replacement);
            await page.waitForFunction(mode => {
                const source = (window as any).__mediaTest.snapshot().nodes.find((node: any) => node.id === "n0");
                return mode === "delete" ? !source : source?.metadata?.storageKey === "replacement-source";
            }, replacement);
            const before = await page.evaluate(() => (window as any).__mediaTest.snapshot());
            await page.evaluate(() => (window as any).__mediaTest.release());
            await page.waitForFunction(() => (window as any).__mediaTest.done);
            const after = await page.evaluate(() => (window as any).__mediaTest.snapshot());
            expect(after.nodes).toEqual(before.nodes);
            expect(after.calls).toEqual(before.calls);
            expect(after.persisted).toBe(0);
            expect(after.connections).toEqual([]);
            expect(after.error).toBeNull();
        } finally { await page.close(); }
    });
}
for (const tool of tools) {
    test(`${tool}: same owner finishes and keeps the existing result path`, async () => {
        const page = await browser.newPage();
        try {
            await page.goto(server.url.toString());
            await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
            await page.evaluate(name => (window as any).__mediaTest.start(name), tool);
            await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
            expect(await page.evaluate(() => (window as any).__mediaTest.error)).toBeNull();
            expect(await page.evaluate(() => Boolean((window as any).__mediaTest.release))).toBe(true);
            await page.evaluate(() => (window as any).__mediaTest.release());
            await page.waitForFunction(() => (window as any).__mediaTest.done);
            const result = await page.evaluate(() => (window as any).__mediaTest.snapshot());
            expect(result.error).toBeNull();
            expect(result.nodes.length).toBeGreaterThan(2);
            expect(result.persisted).toBeGreaterThan(0);
        } finally { await page.close(); }
    });
    for (const mode of ["canvas", "canvas-back"]) {
        test(`${tool}: ${mode} during the first wait prevents late writes and another upload`, async () => {
            const page = await browser.newPage();
            try {
                await page.goto(server.url.toString());
                await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
                await page.evaluate(name => (window as any).__mediaTest.start(name), tool);
                await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
                expect(await page.evaluate(() => (window as any).__mediaTest.error)).toBeNull();
                expect(await page.evaluate(() => Boolean((window as any).__mediaTest.release))).toBe(true);
                await page.evaluate(value => (window as any).__mediaTest.switchOwner(value === "canvas-back" ? "canvas" : value), mode);
                await page.waitForFunction(() => (window as any).__mediaTest.snapshot().nodes.every((node: any) => node.title === "new-owner"));
                if (mode === "canvas-back") {
                    await page.evaluate(() => (window as any).__mediaTest.switchOwner("canvas-return"));
                    await page.waitForFunction(() => (window as any).__mediaTest.snapshot().projectId === "media-canvas-a");
                }
                const before = await page.evaluate(() => (window as any).__mediaTest.snapshot());
                await page.evaluate(() => (window as any).__mediaTest.release());
                await page.waitForFunction(() => (window as any).__mediaTest.done);
                const after = await page.evaluate(() => (window as any).__mediaTest.snapshot());
                expect(after.error).toBeNull();
                expect(after.nodes).toEqual(before.nodes);
                expect(after.connections).toEqual([]);
                expect(after.calls).toEqual(before.calls);
                expect(after.persisted).toBe(0);
                expect(after.bound).toBe(0);
                expect(after.running).toBeNull();
            } finally { await page.close(); }
        });
    }
}

for (const tool of ["cropImageNode", "splitImageNode", "upscaleImageNode"]) {
    for (const ending of ["canvas", "unmount", "late-error"]) {
        test(`${tool}: ${ending} after a later wait keeps the new owner untouched`, async () => {
            const page = await browser.newPage();
            try {
                await page.goto(server.url.toString());
                await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
                await page.evaluate(name => (window as any).__mediaTest.start(name, 2), tool);
                await page.waitForFunction(() => Boolean((window as any).__mediaTest.release) || (window as any).__mediaTest.done);
                expect(await page.evaluate(() => (window as any).__mediaTest.calls.length)).toBe(2);
                expect(await page.evaluate(() => (window as any).__mediaTest.error)).toBeNull();
                if (ending === "unmount") await page.evaluate(() => (window as any).__mediaTest.unmount());
                else {
                    await page.evaluate(mode => (window as any).__mediaTest.switchOwner(mode === "late-error" ? "canvas" : mode), ending);
                    await page.waitForFunction(() => (window as any).__mediaTest.snapshot().nodes.every((node: any) => node.title === "new-owner"));
                }
                const before = await page.evaluate(() => (window as any).__mediaTest.snapshot());
                await page.evaluate(fail => fail ? (window as any).__mediaTest.reject() : (window as any).__mediaTest.release(), ending === "late-error");
                await page.waitForFunction(() => (window as any).__mediaTest.done);
                const after = await page.evaluate(() => (window as any).__mediaTest.snapshot());
                expect(after.nodes).toEqual(before.nodes);
                expect(after.calls).toEqual(before.calls);
                expect(after.persisted).toBe(0);
                expect(after.bound).toBe(0);
                expect(after.error).toBeNull();
            } finally { await page.close(); }
        });
    }
}

for (const action of ["upscaleImageNode", "cropImageNode", "saveAnnotatedImageNode", "saveColorGradedImageNode", "splitImageNode"]) {
    test(`${action} places image results away from existing nodes and saves the same positions and links`, async () => {
        const page = await browser.newPage();
        try {
            await page.goto(server.url.toString());
            await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
            const before = await page.evaluate(() => (window as any).__mediaTest.snapshot().nodes);
            await page.evaluate(name => (window as any).__mediaTest.start(name), action);
            await page.waitForFunction(() => !!(window as any).__mediaTest.release);
            await page.evaluate(() => (window as any).__mediaTest.release());
            await page.waitForFunction(() => {
                const f = (window as any).__mediaTest;
                return f.done && (f.snapshot().nodes.length > 2 || f.error);
            }, undefined, { timeout: 4000 });
            const { after, saved, revealed } = await page.evaluate(() => {
                const f = (window as any).__mediaTest;
                return { after: f.snapshot(), saved: f.saved, revealed: f.revealed };
            });
            expect(after.error).toBeNull();
            expect(after.nodes.slice(0, 2)).toEqual(before);
            const added = after.nodes.slice(2);
            expect(added).toHaveLength(action === "splitImageNode" ? 2 : 1);
            for (const n of added) {
                for (const o of before) {
                    expect(n.position.x >= o.position.x + o.width || n.position.y >= o.position.y + o.height
                        || n.position.x + n.width <= o.position.x || n.position.y + n.height <= o.position.y).toBe(true);
                }
            }
            expect(revealed).toEqual(after.ui);
            expect(after.connections).toHaveLength(added.length);
            expect(saved.mediaConnections).toEqual(after.connections);
            expect(saved.mediaNodes).toEqual(added);
        } finally { await page.close(); }
    });
}

for (const change of ["delete", "replace", "select"]) {
    test(`resize finishing after ${change} respects the live canvas and selection`, async () => {
        const page = await browser.newPage();
        try {
            await page.goto(server.url.toString());
            await page.waitForFunction(() => Boolean((window as any).__mediaTest?.start));
            await page.evaluate(() => (window as any).__mediaTest.start("upscaleImageNode", 3));
            await page.waitForFunction(() => !!(window as any).__mediaTest.release);
            await page.evaluate(mode => {
                const f = (window as any).__mediaTest;
                if (mode === "select") f.selectOther();
                else f.changeSource(mode);
            }, change);
            await page.waitForFunction(mode => {
                const state = (window as any).__mediaTest.snapshot();
                if (mode === "select") return state.ui.includes("n1");
                return mode === "delete" ? state.nodes.length === 1 : state.nodes[0]?.metadata.storageKey === "replacement-source";
            }, change);
            await page.evaluate(() => (window as any).__mediaTest.release());
            await page.waitForFunction(() => (window as any).__mediaTest.done);
            const state = await page.evaluate(() => (window as any).__mediaTest.snapshot());
            expect(state.error).toBeNull();
            expect(state.persisted).toBe(change === "select" ? 1 : 0);
            if (change === "select") expect(state.ui).toEqual(["n1"]);
            else expect(state.connections).toHaveLength(0);
            expect(await page.evaluate(() => (window as any).__mediaTest.revealed)).toBeUndefined();
        } finally { await page.close(); }
    });
}
