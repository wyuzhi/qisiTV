import assert from "node:assert/strict";
import test from "node:test";

import "./node-registry/definitions/index.ts";
// @ts-expect-error -- Node 原生 TypeScript 测试运行器需要保留扩展名。
import { canvasNodeHasCommittedContent, writeCanvasNodePrompt } from "./canvas-node-prompt.ts";
// @ts-expect-error -- Node 原生 TypeScript 测试运行器需要保留扩展名。
import { attachStoryboardConnections, createStoryboardRow } from "./canvas-project-domain.ts";
// @ts-expect-error -- Node 原生 TypeScript 测试运行器需要保留扩展名。
import { compileStoryboardVideoPrompt, syncBoundStoryboardTargetsForRows } from "./canvas-storyboard-materializer.ts";
// @ts-expect-error -- Node 原生 TypeScript 测试运行器需要保留扩展名。
import { CanvasNodeType, type CanvasNodeData, type StoryboardRow } from "../../types/canvas.ts";

function node(type: CanvasNodeData["type"], metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return {
        id: `${type}-node`,
        type,
        title: "测试节点",
        position: { x: 0, y: 0 },
        width: 320,
        height: 180,
        metadata,
    };
}

test("媒体节点已有结果时只更新下一版提示词草稿", () => {
    for (const type of [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio]) {
        const current = node(type, {
            content: `https://example.com/${type}`,
            prompt: "已提交提示词",
            composerContent: "旧草稿",
            status: "success",
        });

        assert.equal(canvasNodeHasCommittedContent(current), true);
        assert.deepEqual(writeCanvasNodePrompt(current, "下一版提示词").metadata, {
            content: `https://example.com/${type}`,
            prompt: "已提交提示词",
            composerContent: "下一版提示词",
            status: "success",
        });
    }
});

test("空媒体草稿同时初始化提交提示词和编辑提示词", () => {
    const current = node(CanvasNodeType.Video, { status: "idle" });

    assert.equal(canvasNodeHasCommittedContent(current), false);
    assert.deepEqual(writeCanvasNodePrompt(current, "第一版提示词").metadata, {
        status: "idle",
        prompt: "第一版提示词",
        composerContent: "第一版提示词",
    });
});

test("图片仅保留 storageKey 时仍视为已有媒体结果", () => {
    const current = node(CanvasNodeType.Image, {
        storageKey: "canvas/image/result.png",
        prompt: "已提交提示词",
    });

    assert.equal(canvasNodeHasCommittedContent(current), true);
    assert.equal(writeCanvasNodePrompt(current, "新草稿").metadata?.prompt, "已提交提示词");
});

test("文本提示词本身不构成已提交内容", () => {
    const draft = node(CanvasNodeType.Text, { prompt: "文本草稿" });
    const committed = node(CanvasNodeType.Text, { content: "已生成文本", prompt: "已提交提示词" });

    assert.equal(canvasNodeHasCommittedContent(draft), false);
    assert.equal(canvasNodeHasCommittedContent(committed), true);
    assert.equal(writeCanvasNodePrompt(draft, "新文本草稿").metadata?.prompt, "新文本草稿");
    assert.equal(writeCanvasNodePrompt(committed, "下一版文本草稿").metadata?.prompt, "已提交提示词");
});

test("调用方可先清理失败任务元数据，再由统一写入器保存草稿", () => {
    const current = node(CanvasNodeType.Video, {
        content: "https://example.com/video.mp4",
        prompt: "已提交提示词",
        promptTemplateOperation: "storyboard-video",
        promptTemplateVariables: { shot: "1" },
        taskId: "failed-task",
    });
    const metadata = { ...current.metadata, taskId: undefined };

    const updated = writeCanvasNodePrompt(current, "修订草稿", {
        metadata,
        clearPromptTemplate: true,
    });

    assert.equal(updated.metadata?.prompt, "已提交提示词");
    assert.equal(updated.metadata?.composerContent, "修订草稿");
    assert.equal(updated.metadata?.taskId, undefined);
    assert.equal(updated.metadata?.promptTemplateOperation, undefined);
    assert.equal(updated.metadata?.promptTemplateVariables, undefined);
});

test("分镜行更新时自动同步未手动偏离的绑定节点草稿，并跳过已手动编辑的节点草稿", () => {
    const prevRow: StoryboardRow = {
        ...createStoryboardRow(1),
        id: "shot-1",
        plotDescription: "原始画面",
        imageGenerationPrompt: "旧图片提示词",
        videoMotionPrompt: "旧视频提示词",
        imageNodeId: "img-1",
        videoNodeId: "vid-1",
    };
    const nextRow: StoryboardRow = {
        ...prevRow,
        imageGenerationPrompt: "新图片提示词",
        videoMotionPrompt: "新视频提示词",
    };
    const scriptNode = node(CanvasNodeType.Script, {
        storyboard: {
            rows: [prevRow],
            visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
            referenceNodeIds: [],
        },
    });
    const imageNode = {
        ...node(CanvasNodeType.Image, {
            content: "https://example.com/img-1.png",
            prompt: "旧图片提示词",
            composerContent: "旧图片提示词",
            status: "success",
        }),
        id: "img-1",
    };
    const videoNodeManuallyEdited = {
        ...node(CanvasNodeType.Video, {
            content: "https://example.com/vid-1.mp4",
            prompt: "旧视频提示词",
            composerContent: "用户在节点上单独手改的运镜草稿",
            status: "success",
        }),
        id: "vid-1",
    };

    const { nodes: synced } = syncBoundStoryboardTargetsForRows(
        scriptNode,
        [prevRow],
        [nextRow],
        [scriptNode, imageNode, videoNodeManuallyEdited],
        [],
    );
    const updatedImage = synced.find((item) => item.id === "img-1");
    const updatedVideo = synced.find((item) => item.id === "vid-1");

    assert.equal(updatedImage?.metadata?.prompt, "旧图片提示词");
    assert.equal(updatedImage?.metadata?.composerContent, "新图片提示词");
    assert.equal(updatedVideo?.metadata?.composerContent, "用户在节点上单独手改的运镜草稿");
});

test("有声视频草稿与后端同源编入分镜对白，且前端改运镜/改台词/连线不丢失台词", () => {
    assert.equal(compileStoryboardVideoPrompt("周伯提灯轻敲玻璃门", "周伯：小陈，开门。", true), "周伯提灯轻敲玻璃门\n对白：周伯：“小陈，开门。”");
    assert.equal(compileStoryboardVideoPrompt("周伯上前准备开门", "周伯：开门", true), "周伯上前准备开门\n对白：周伯：“开门”");
    assert.equal(compileStoryboardVideoPrompt("苏晴拍窗大喊：“开门！求你开门——”", "开门！求你开门——", true), "苏晴拍窗大喊：“开门！求你开门——”");
    assert.equal(compileStoryboardVideoPrompt("灯光微微闪烁", "无对白", true), "灯光微微闪烁");
    assert.equal(compileStoryboardVideoPrompt("陈默停住脚步", "对白：陈默：“别动。”", true), "陈默停住脚步\n对白：陈默：“别动。”");
    assert.equal(compileStoryboardVideoPrompt("镜头缓慢推进", "不应出现在静音草稿里", false), "镜头缓慢推进");

    const prevRow: StoryboardRow = {
        ...createStoryboardRow(1),
        id: "shot-audio-1",
        videoMotionPrompt: "陈默猛地抬头",
        dialogue: "陈默：谁在外面？",
        videoNodeId: "vid-audio",
    };
    const scriptNode = node(CanvasNodeType.Script, {
        storyboard: {
            rows: [prevRow],
            visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
            referenceNodeIds: [],
        },
    });
    // 模拟助手准备好的有声视频节点（已带编译后的对白）
    const audioVideoNode = {
        ...node(CanvasNodeType.Video, {
            generateAudio: "true",
            prompt: "陈默猛地抬头\n对白：陈默：“谁在外面？”",
            composerContent: "陈默猛地抬头\n对白：陈默：“谁在外面？”",
            status: "idle",
        }),
        id: "vid-audio",
    };
    // 1. 用户在前端改运镜：不误判为节点手改，且继续保留对白
    const motionEditedRow: StoryboardRow = { ...prevRow, videoMotionPrompt: "陈默猛地抬头抓起手电" };
    const afterMotionEdit = syncBoundStoryboardTargetsForRows(scriptNode, [prevRow], [motionEditedRow], [scriptNode, audioVideoNode], []);
    assert.equal(
        afterMotionEdit.nodes.find((item) => item.id === "vid-audio")?.metadata?.composerContent,
        "陈默猛地抬头抓起手电\n对白：陈默：“谁在外面？”",
    );

    // 2. 用户在前端改对白：同步更新有声视频节点草稿
    const dialogueEditedRow: StoryboardRow = { ...motionEditedRow, dialogue: "陈默：门锁怎么自己开了？" };
    const afterDialogueEdit = syncBoundStoryboardTargetsForRows(
        afterMotionEdit.nodes.find((item) => item.id === scriptNode.id)!,
        [motionEditedRow],
        [dialogueEditedRow],
        afterMotionEdit.nodes,
        [],
    );
    assert.equal(
        afterDialogueEdit.nodes.find((item) => item.id === "vid-audio")?.metadata?.composerContent,
        "陈默猛地抬头抓起手电\n对白：陈默：“门锁怎么自己开了？”",
    );

    // 3. 静音视频节点修改对白不拼接对白行
    const silentVideoNode = {
        ...node(CanvasNodeType.Video, {
            generateAudio: "false",
            prompt: "陈默猛地抬头",
            composerContent: "陈默猛地抬头",
            status: "idle",
        }),
        id: "vid-silent",
    };
    const silentPrev: StoryboardRow = { ...prevRow, videoNodeId: "vid-silent" };
    const silentNext: StoryboardRow = { ...silentPrev, dialogue: "静音镜头不应编入" };
    const afterSilentDialogue = syncBoundStoryboardTargetsForRows(
        { ...scriptNode, metadata: { storyboard: { rows: [silentPrev], visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"], referenceNodeIds: [] } } },
        [silentPrev],
        [silentNext],
        [scriptNode, silentVideoNode],
        [],
    );
    assert.equal(afterSilentDialogue.nodes.find((item) => item.id === "vid-silent")?.metadata?.composerContent, "陈默猛地抬头");

    // 4. 从分镜行拖线连到有声视频节点同样编入对白
    const freshAudioVideo = { ...node(CanvasNodeType.Video, { generateAudio: "true", status: "idle" }), id: "vid-linked" };
    const unlinkedRow: StoryboardRow = { ...prevRow, videoNodeId: undefined };
    const scriptForLink = node(CanvasNodeType.Script, {
        storyboard: {
            rows: [unlinkedRow],
            visibleColumns: ["shotNumber", "durationSeconds", "videoMotionPrompt", "dialogue", "assets"],
            referenceNodeIds: [],
        },
    });
    const linked = attachStoryboardConnections(
        [scriptForLink, freshAudioVideo],
        [],
        [{ id: "edge-1", fromNodeId: scriptForLink.id, toNodeId: "vid-linked", fromHandleId: "row:shot-audio-1" }],
    );
    assert.equal(
        linked.nodes.find((item) => item.id === "vid-linked")?.metadata?.composerContent,
        "陈默猛地抬头\n对白：陈默：“谁在外面？”",
    );
});
