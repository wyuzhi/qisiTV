import { createRoot } from "react-dom/client";

import { SkillGuideModal } from "@/pages/skills/skill-guide-modal";

function Harness() {
    return (
        <div className="app-user-workspace app-product-workspace">
            <SkillGuideModal open onClose={() => undefined} />
        </div>
    );
}

createRoot(document.getElementById("root")!).render(<Harness />);
