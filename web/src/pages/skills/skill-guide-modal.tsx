import { AppModal } from "@/components/ui/product/app-modal";

import skillsGuidePage from "../../../../docs/content/docs/plugins/skills.mdx?raw";
import { SkillReleaseMarkdown } from "./market-file-preview";
import "./marketplace.css";

export function SkillGuideModal({ open, onClose }: { open: boolean; onClose: () => void }) {
    return (
        <AppModal
            flush
            scrollBody
            className="skill-release-dialog"
            wrapClassName="skill-release-wrap"
            open={open}
            title="技能编写指南"
            width="min(760px, calc(100vw - 32px))"
            footer={null}
            destroyOnHidden
            onCancel={onClose}
        >
            <div className="skill-market-preview" role="region" tabIndex={0} aria-label="技能编写指南">
                <SkillReleaseMarkdown content={skillsGuidePage} />
            </div>
        </AppModal>
    );
}
