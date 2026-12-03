import { Button, Input, Tag } from "antd";
import { ChevronRight, Plus, X } from "lucide-react";

import {
    ASSISTANT_MCP_PRESETS,
    approvalPolicyShortLabel,
    type AssistantMcpPreset,
} from "./assistant-mcp-presets";

type PresetPickerProps = {
    onSelect: (preset: AssistantMcpPreset) => void;
};

export function AssistantMcpPresetPicker({ onSelect }: PresetPickerProps) {
    return (
        <ul className="agent-mcp-preset-list" aria-label="常用专业工具 MCP 预设">
            {ASSISTANT_MCP_PRESETS.map((preset) => (
                <li key={preset.id}>
                    <button
                        type="button"
                        className="agent-mcp-preset-card"
                        data-mcp-preset={preset.id}
                        onClick={() => onSelect(preset)}
                    >
                        <div className="agent-mcp-preset-card-head">
                            <span className="agent-mcp-preset-title">{preset.title}</span>
                            <ChevronRight size={15} className="agent-mcp-preset-arrow" aria-hidden="true" />
                        </div>
                        <p className="agent-mcp-preset-summary">{preset.summary}</p>
                        <div className="agent-mcp-preset-tags">
                            <Tag variant="filled">{preset.category}</Tag>
                            <Tag variant="filled">{preset.transport === "http" ? "HTTP" : "本地命令"}</Tag>
                            <Tag variant="filled">{approvalPolicyShortLabel(preset.approvalPolicy)}</Tag>
                        </div>
                    </button>
                </li>
            ))}
        </ul>
    );
}

type PresetGuideProps = {
    preset: AssistantMcpPreset;
    values: Record<string, string>;
    onChangeValue: (key: string, value: string) => void;
};

export function AssistantMcpPresetGuide({ preset, values, onChangeValue }: PresetGuideProps) {
    return (
        <div className="agent-mcp-preset-guide">
            <details className="agent-mcp-checklist">
                <summary>准备清单（{preset.prerequisites.length} 项）</summary>
                <ol>
                    {preset.prerequisites.map((step, index) => (
                        <li key={index}>{step}</li>
                    ))}
                </ol>
            </details>

            {preset.guidedFields.length > 0 && (
                <div className="agent-mcp-guided-fields">
                    {preset.guidedFields.map((field) => (
                        <label key={`${field.target}:${field.key}`} className="agent-mcp-field">
                            <span>
                                {field.label}
                                {field.required ? " *" : ""}
                            </span>
                            {field.secret ? (
                                <Input.Password
                                    value={values[field.key] ?? ""}
                                    placeholder={field.placeholder}
                                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                                />
                            ) : (
                                <Input
                                    value={values[field.key] ?? ""}
                                    placeholder={field.placeholder}
                                    onChange={(e) => onChangeValue(field.key, e.target.value)}
                                />
                            )}
                            {field.hint ? <span className="agent-mcp-field-hint">{field.hint}</span> : null}
                        </label>
                    ))}
                </div>
            )}
        </div>
    );
}

export type SecretKeyValueRow = { id: string; key: string; value: string };

type SecretKeyValueFieldProps = {
    label: string;
    removePrefix: string;
    keyPlaceholder: string;
    existingKeys: string[];
    removedKeys: string[];
    rows: SecretKeyValueRow[];
    onAddRow: () => void;
    onRemoveExisting: (key: string) => void;
    onUpdateRow: (id: string, patch: Partial<Pick<SecretKeyValueRow, "key" | "value">>) => void;
    onRemoveRow: (id: string) => void;
};

export function AssistantMcpSecretKeyValueField({
    label,
    removePrefix,
    keyPlaceholder,
    existingKeys,
    removedKeys,
    rows,
    onAddRow,
    onRemoveExisting,
    onUpdateRow,
    onRemoveRow,
}: SecretKeyValueFieldProps) {
    const visibleExisting = existingKeys.filter((k) => !removedKeys.includes(k));
    return (
        <div className="agent-mcp-field">
            <div className="agent-mcp-field-head">
                <span>{label}</span>
                <Button size="small" type="text" icon={<Plus size={13} />} onClick={onAddRow}>
                    新增
                </Button>
            </div>
            {visibleExisting.length > 0 && (
                <div className="agent-mcp-secret-tags">
                    {visibleExisting.map((key) => (
                        <span key={key} className="agent-mcp-secret-tag">
                            {key}
                            <button
                                type="button"
                                aria-label={`${removePrefix} ${key}`}
                                onClick={() => onRemoveExisting(key)}
                            >
                                <X size={12} />
                            </button>
                        </span>
                    ))}
                </div>
            )}
            {rows.map((row) => (
                <div key={row.id} className="agent-mcp-kv-row">
                    <Input
                        placeholder={keyPlaceholder}
                        value={row.key}
                        onChange={(e) => onUpdateRow(row.id, { key: e.target.value })}
                    />
                    <Input.Password
                        placeholder="值"
                        value={row.value}
                        onChange={(e) => onUpdateRow(row.id, { value: e.target.value })}
                    />
                    <Button
                        type="text"
                        size="small"
                        aria-label="删除该行"
                        icon={<X size={14} />}
                        onClick={() => onRemoveRow(row.id)}
                    />
                </div>
            ))}
        </div>
    );
}
