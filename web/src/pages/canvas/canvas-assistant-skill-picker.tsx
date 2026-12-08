import { Button, Input } from "antd";
import { ArrowLeft, Check, ChevronDown, Eye, Plus, Search, Upload } from "lucide-react";
import { useRef, useState } from "react";

import { skillCategoryLabel, skillOrigin } from "@/pages/skills/skill-catalog";
import type { AssistantSkillSelection } from "@/services/api/agent-assistant";
import type { Skill } from "@/services/api/skills";

type Props = {
    skills: Skill[];
    selected: AssistantSkillSelection[];
    loading: boolean;
    error: string;
    searchable: boolean;
    onToggle: (skill: Skill) => void;
    onRetry: () => void;
    onInstall?: () => void;
    onCreate?: () => void;
};

export function CanvasAssistantSkillPicker({ skills, selected, loading, error, searchable, onToggle, onRetry, onInstall, onCreate }: Props) {
    const [query, setQuery] = useState("");
    const [origin, setOrigin] = useState("");
    const [category, setCategory] = useState("");
    const [preview, setPreview] = useState<Skill | null>(null);
    const listRef = useRef<HTMLDivElement>(null);
    const keyword = query.trim().toLowerCase();
    const origins = searchable ? [...new Set(skills.map(skill => skillOrigin(skill).label))] : [];
    const categories = searchable ? [...new Set(skills.map(skill => skillCategoryLabel(skill.tag)))] : [];
    const visibleSkills = skills.filter(skill => (
        (!origin || skillOrigin(skill).label === origin) &&
        (!category || skillCategoryLabel(skill.tag) === category) &&
        (!keyword || skill.skillName.toLowerCase().includes(keyword) || skill.description?.toLowerCase().includes(keyword))
    ));

    if (preview) {
        return <div className="canvas-assistant-studio-skill-preview" role="group" aria-label="技能预览">
            <button type="button" autoFocus onClick={() => setPreview(null)}><ArrowLeft size={14} />返回技能</button>
            <h3>{preview.skillName}</h3>
            {preview.description ? <p>{preview.description}</p> : null}
            {preview.version ? <small>版本 {preview.version}</small> : null}
            <Button size="small" type="primary" onClick={() => onToggle(preview)}>{selected.some(item => item.skillId === preview.skillId) ? "移除技能" : "添加技能"}</Button>
        </div>;
    }

    return (
        <div className={searchable ? "canvas-assistant-studio-skill-picker" : "canvas-assistant-picker"} role="group" aria-label="已安装技能">
            {searchable ? (
                <Input
                    autoFocus
                    allowClear
                    size="small"
                    prefix={<Search size={15} aria-hidden="true" />}
                    aria-label="搜索已安装技能"
                    placeholder="搜索技能"
                    value={query}
                    onChange={event => setQuery(event.target.value)}
                    onKeyDown={event => {
                        if (event.key !== "ArrowDown" || event.nativeEvent.isComposing) return;
                        const firstResult = listRef.current?.querySelector<HTMLButtonElement>("button[aria-pressed]");
                        if (!firstResult) return;
                        event.preventDefault();
                        firstResult.focus();
                    }}
                />
            ) : null}
            {searchable ? <div className="canvas-assistant-studio-skill-filters">
                <span>技能</span>
                <label><select aria-label="按来源筛选技能" value={origin} onChange={event => setOrigin(event.target.value)}>
                    <option value="">全部来源</option>
                    {origins.map(value => <option key={value}>{value}</option>)}
                </select><ChevronDown size={13} aria-hidden="true" /></label>
                <label><select aria-label="按分类筛选技能" value={category} onChange={event => setCategory(event.target.value)}>
                    <option value="">全部分类</option>
                    {categories.map(value => <option key={value}>{value}</option>)}
                </select><ChevronDown size={13} aria-hidden="true" /></label>
            </div> : null}
            <div ref={listRef} className={searchable ? "canvas-assistant-studio-skill-list" : undefined}>
            {loading ? <span role="status">正在读取技能…</span> : error ? (
                <><span role="status">{error}</span><Button size="small" onClick={onRetry}>重新读取</Button></>
            ) : visibleSkills.length ? (
                visibleSkills.map(skill => {
                    const active = selected.some(item => item.skillId === skill.skillId);
                    if (!searchable) return <button key={skill.skillId} type="button" aria-pressed={active} onClick={() => onToggle(skill)}>{skill.skillName} · {skill.version}</button>;
                    const cover = skill.showcaseMedia?.find(item => item.type === "image" && /^https?:\/\//i.test(item.showcaseUrl))?.showcaseUrl;
                    return <div className="canvas-assistant-studio-skill-row" key={skill.skillId}>
                        <button type="button" aria-pressed={active} aria-label={skill.skillName} onClick={() => onToggle(skill)} title={skill.skillName}>
                            {cover ? <img className="canvas-assistant-studio-skill-cover" src={cover} alt="" loading="lazy" referrerPolicy="no-referrer" /> : null}
                            <span className="canvas-assistant-studio-skill-name">{skill.skillName}</span>
                            {active ? <Check size={14} aria-hidden="true" /> : null}
                        </button>
                        <button className="canvas-assistant-studio-skill-preview-btn" type="button" aria-label={`预览技能 ${skill.skillName}`} title="预览技能" onClick={() => setPreview(skill)}><Eye size={14} /></button>
                    </div>;
                })
            ) : <span>{keyword || origin || category ? "没有匹配的技能" : "还没有已安装的技能。"}</span>}
            </div>
            <div className={searchable ? "canvas-assistant-studio-skill-actions" : undefined}>
                <Button type={searchable ? "text" : "default"} size="small" icon={searchable ? <Upload size={15} aria-hidden="true" /> : undefined} disabled={!onInstall} onClick={onInstall}>{searchable ? "上传本地技能文件" : "安装技能"}</Button>
                {searchable && onCreate ? <Button type="text" size="small" icon={<Plus size={15} aria-hidden="true" />} onClick={onCreate}>新建技能</Button> : null}
            </div>
        </div>
    );
}
