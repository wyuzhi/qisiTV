import { useEffect, useState } from "react";
import { Button, Select } from "antd";
import { Sparkles } from "lucide-react";

import type { ModelCapabilityConfig } from "@/lib/model-capabilities";
import { matchRecommendedTemplate, templatesForCapability } from "@/lib/model-capability-templates";
import type { ModelCapability } from "@/stores/use-config-store";

export function ModelCapabilityTemplateBar({
    capability,
    model,
    disabled = false,
    onApply,
}: {
    capability: ModelCapability;
    model: string;
    disabled?: boolean;
    onApply: (config: ModelCapabilityConfig) => void;
}) {
    const templates = templatesForCapability(capability);
    const recommended = matchRecommendedTemplate(capability, model);
    const [selectedId, setSelectedId] = useState<string>(recommended?.id || templates[0]?.id || "");

    useEffect(() => {
        setSelectedId(recommended?.id || templates[0]?.id || "");
    }, [capability, model, recommended?.id]);

    if (!templates.length) return null;
    const selectedTemplate = templates.find((item) => item.id === selectedId) || templates[0];

    return (
        <div className="mb-3 rounded-lg border border-border/60 bg-muted/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                    <Sparkles className="size-3.5 text-foreground/65" aria-hidden="true" />
                    <span>一键套用能力模板</span>
                </div>
                {recommended ? (
                    <span className="text-[var(--fs-tiny)] text-foreground/50">按模型名推荐：{recommended.label}</span>
                ) : null}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
                <Select
                    aria-label="选择能力模板"
                    className="min-w-0 flex-1"
                    size="small"
                    disabled={disabled}
                    value={selectedTemplate?.id}
                    options={templates.map((item) => ({ label: item.label, value: item.id }))}
                    onChange={setSelectedId}
                />
                <Button
                    size="small"
                    disabled={disabled || !selectedTemplate}
                    onClick={() => {
                        if (selectedTemplate) onApply(selectedTemplate.build());
                    }}
                >
                    套用模板
                </Button>
            </div>
            {selectedTemplate?.description ? (
                <p className="mb-0 mt-1.5 text-[var(--fs-tiny)] leading-5 text-foreground/52">{selectedTemplate.description}</p>
            ) : null}
        </div>
    );
}
