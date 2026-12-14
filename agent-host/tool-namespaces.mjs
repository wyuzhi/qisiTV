// BeefTV 7 个能力命名空间的 Pi 原生映射：
// 与 Go backend/internal/operations/namespaces.go 保持同一份领域分类，
// 直接利用 Pi 1.6.0 原生 Extension namespace + deferred + tool_search + codemode 能力，
// 不在 BeefTV 侧自建平行工具路由或标签状态机。
import { defineExtension } from '@earendil-works/pi-durable';

export const DEFAULT_BEEFTV_NAMESPACES = [
  {
    name: 'canvas',
    aliases: ['画布', '节点', '连线', '视图', '聚焦'],
    description: '画布摘要、节点连线与界面控制',
    instructions: '按需读节点（canvas_nodes_get / canvas_digest），需长正文再读 canvas_get；带用户看节点、跳时间线或打开编辑面板用 canvas_ui_control。',
  },
  {
    name: 'storyboard',
    aliases: ['分镜', '剧本'],
    description: '分镜表准备、首帧/视频草稿与按行增删改',
    instructions: '新短片优先一次 canvas_script_prepare 提交分镜与首帧/视频草稿；增删改行用 canvas_script_rows_append / row_update / row_remove。',
  },
  {
    name: 'generate',
    aliases: ['生成', '模型', '任务', '首尾帧'],
    description: '模型目录、参数/首尾帧配置、提案提交与任务管理',
    instructions: '先查 model_catalog，再用 canvas_node_configure / canvas_nodes_configure 配参数（支持 videoStartFrameNodeId / videoEndFrameNodeId / videoMiddleFrameNodeId 显式指定首尾帧或单尾帧 L2V），再经 canvas_generation_propose 提案确认。',
  },
  {
    name: 'media',
    aliases: ['媒体', '审片', '拉片', '反推', '抽帧', '拆图', '拆镜', '分镜拆解', '宫格', '音画分离', '合规标识', 'AI标识', '超分', '去字幕', '去水印', '擦除'],
    description: '视频事实提取与编译、自动拆镜、抽帧、拆图、音画分离、合规角标、超分、擦除与审片',
    instructions: '事实提取用 media_analyze_facts / media_compile_facts；本地免费处理用 canvas_video_split_shots / extract_frames / separate_audio / add_label 与 canvas_image_split_grid；云端加工用 canvas_media_upscale / canvas_video_smart_erase；审片先 media_overview。',
  },
  {
    name: 'timeline',
    aliases: ['时间线', '剪辑', '导出', '成片'],
    description: '时间线编排、局部刷新、本地渲染与一键成片交付',
    instructions: '优先一次 canvas_timeline_deliver 完成时间线保存、本地渲染与成片绑定；只重做单镜且剪辑不变时传 refreshNodeIds。',
  },
  {
    name: 'library',
    aliases: ['素材库', '项目', '角色', '主体卡', '风格', '文件'],
    description: '主体卡、素材/项目检索与文档导出',
    instructions: '角色/场景/道具用 asset_entity_upsert；复用素材，长文档 file_read，交付 file_export。',
  },
  {
    name: 'workspace',
    aliases: ['工作区', '设置', '偏好', '云同步', '团队空间', '会员', '自动下载', '提示音', '外观', '代理', '存储', '清理', '缓存', '技能', '插件', '渠道', '联网', '网页', '底层接口'],
    description: '工作区设置、存储清理、画布云同步、联网、渠道/协议插件与技能',
    instructions: '设置用 workspace_settings_get/update；清理空间用 workspace_storage_inspect/cleanup；云同步查 workspace_cloud_sync_status（未登录开 account，已登录用 set_space 切空间与算力池，或用 list/push/pull/revisions/restore/remove/purge_trash/preferences 或开 cloud_sync）；联网用 web_search/fetch；渠道先 list/probe 再 upsert；协议先 inspect/validate/try 再 install。',
  },
];

// 低频/专项工具默认标为 deferred，平时不塞进模型工具声明，由 Pi 原生 tool_search 或 codemode 按命名空间按需加载。
export const DEFERRED_HOST_TOOL_LABELS = new Set([
  // canvas 低频操作（canvas.node.move 保持直露以兼容既有跨画布移动回归）
  'canvas.digest',
  'canvas.ui.control',
  'canvas.create',
  'canvas.node.delete',
  'canvas.edge.delete',
  'canvas.node.bind_asset',
  'canvas.task.bind',
  'canvas.document.commit',
  // generate 低频操作
  'generation.estimate',
  'task.get',
  'task.cancel',
  // media 加工与专项检测
  'canvas.video.extract_frames',
  'canvas.video.separate_audio',
  'canvas.video.add_label',
  'canvas.video.split_shots',
  'canvas.image.split_grid',
  'canvas.media.upscale',
  'canvas.video.smart_erase',
  'media.check',
  'media.review',
  'media.analyze_facts',
  'media.compile_facts',
  'media.transcribe',
  // timeline 剪辑与渲染（canvas_timeline_deliver 与恢复导出 canvas_project_export 保持直露）
  'canvas.timeline.update',
  'canvas.timeline.render',
  // library 检索与设定集（asset.get 保持直露以兼容既有探针与单素材速查）
  'project.media.search',
  'project.canvas.search',
  'project.bible.get',
  'project.bible.update',
  'file.export',
  'localmount.list',
  'localmount.items',
  'localmount.materialize',
  // workspace 技能市场、投稿、生态配置与底层网关（web.search / web.fetch 保持直露）
  'skill.catalog',
  'skill.market.search',
  'skill.market.get',
  'skill.market.file',
  'skill.market.install',
  'skill.github.install',
  'skill.publish.prepare',
  'skill.publish.status',
  'skill.draft',
  'workspace.channel.list',
  'workspace.channel.probe',
  'workspace.channel.upsert',
  'workspace.web_search.configure',
  'workspace.settings.get',
  'workspace.settings.update',
  'workspace.storage.inspect',
  'workspace.storage.cleanup',
  'workspace.cloud_sync.status',
  'workspace.cloud_sync.list',
  'workspace.cloud_sync.push',
  'workspace.cloud_sync.pull',
  'workspace.cloud_sync.revisions',
  'workspace.cloud_sync.restore',
  'workspace.cloud_sync.remove',
  'workspace.cloud_sync.purge_trash',
  'workspace.cloud_sync.preferences',
  'workspace.cloud_sync.set_space',
  'plugin.catalog',
  'plugin.market.search',
  'plugin.protocol.inspect',
  'plugin.protocol.validate',
  'plugin.protocol.try',
  'plugin.protocol.install',
  'plugin.install',
  'business.list',
  'business.call',
]);

export function resolveHostToolCategory(tool) {
  const explicit = String(tool?.category || '').trim().toLowerCase();
  if (explicit && DEFAULT_BEEFTV_NAMESPACES.some((ns) => ns.name === explicit)) {
    return explicit;
  }
  const id = String(tool?.label || tool?.name || '').replace(/_/g, '.');
  if (id === 'canvas.script.prepare' || id.startsWith('canvas.script.')) return 'storyboard';
  if (
    id === 'canvas.node.configure' ||
    id === 'canvas.nodes.configure' ||
    id === 'model.catalog' ||
    id === 'generation.estimate' ||
    id.startsWith('canvas.generation.') ||
    id.startsWith('task.')
  ) {
    return 'generate';
  }
  if (
    id === 'canvas.video.extract.frames' ||
    id === 'canvas.video.extract_frames' ||
    id === 'canvas.video.separate.audio' ||
    id === 'canvas.video.separate_audio' ||
    id === 'canvas.video.add.label' ||
    id === 'canvas.video.add_label' ||
    id === 'canvas.video.split.shots' ||
    id === 'canvas.video.split_shots' ||
    id === 'canvas.image.split.grid' ||
    id === 'canvas.image.split_grid' ||
    id === 'canvas.media.upscale' ||
    id === 'canvas.video.smart.erase' ||
    id === 'canvas.video.smart_erase' ||
    id.startsWith('media.')
  ) {
    return 'media';
  }
  if (id.startsWith('canvas.timeline.') || id === 'canvas.project.export') return 'timeline';
  if (id.startsWith('asset.') || id.startsWith('project.') || id.startsWith('file.') || id.startsWith('localmount.')) return 'library';
  if (
    id.startsWith('skill.') ||
    id.startsWith('business.') ||
    id.startsWith('plan.') ||
    id.startsWith('conversation.') ||
    id.startsWith('web.') ||
    id.startsWith('workspace.') ||
    id.startsWith('plugin.')
  ) {
    return 'workspace';
  }
  if (id.startsWith('canvas.') || id === 'agent.guide') return 'canvas';
  return 'workspace';
}

export function normalizeNamespaces(customNamespaces = []) {
  const byName = new Map();
  for (const item of DEFAULT_BEEFTV_NAMESPACES) {
    byName.set(item.name, item);
  }
  for (const item of Array.isArray(customNamespaces) ? customNamespaces : []) {
    const name = String(item?.name || '').trim().toLowerCase();
    if (!name) continue;
    byName.set(name, {
      name,
      aliases: Array.isArray(item.aliases) ? item.aliases.filter(Boolean) : [],
      description: String(item.description || '').trim() || name,
      ...(item.instructions ? { instructions: String(item.instructions).trim() } : {}),
    });
  }
  return [...byName.values()];
}

// 把宿主的业务工具按 7 个能力域拆成 Pi 原生带 namespace 的 Extension 列表。
export function buildHostNamespaceExtensions({ tools = [], namespaces = [], wrapTool }) {
  const specs = normalizeNamespaces(namespaces);
  const grouped = new Map(specs.map((spec) => [spec.name, []]));
  for (const tool of tools) {
    const category = resolveHostToolCategory(tool);
    const bucket = grouped.get(category) || grouped.get('workspace');
    bucket.push(typeof wrapTool === 'function' ? wrapTool(tool) : tool);
  }
  return specs.map((spec) => defineExtension({
    name: `beeftv.ns.${spec.name}.v1`,
    namespace: {
      name: spec.name,
      description: spec.description,
      ...(spec.instructions ? { instructions: spec.instructions } : {}),
    },
    tools: grouped.get(spec.name) || [],
  }));
}
