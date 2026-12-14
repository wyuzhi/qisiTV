import { Link } from "react-router";

import { BrandLogoFrame } from "@/components/brand/brand-logo";
import { DEFAULT_PUBLIC_APPEARANCE, useAppearanceStore } from "@/stores/use-appearance-store";

export function WorkspaceBrandLink({ className, showWordmark, onNavigate }: {
    className: string;
    showWordmark?: boolean;
    onNavigate?: () => void;
}) {
    const brandName = useAppearanceStore((state) => state.appearance.brandName);
    return (
        <Link to="/" onClick={onNavigate} className={className} aria-label={`${brandName}首页`}>
            <span className="flex min-w-0 items-center gap-2">
                <BrandLogoFrame
                    className="app-workspace-brand-mark grid size-7 shrink-0 place-items-center rounded-[var(--r-sm)]"
                    logoClassName="size-5 object-contain"
                    fallback={<span className="app-workspace-brand-placeholder" aria-hidden>Q</span>}
                />
                {showWordmark ? (
                    <span className="flex min-w-0">
                        <span
                            className="app-workspace-brand-wordmark leading-none font-semibold"
                            data-default-brand={brandName === DEFAULT_PUBLIC_APPEARANCE.brandName || undefined}
                        >
                            {brandName}
                        </span>
                    </span>
                ) : null}
            </span>
        </Link>
    );
}
