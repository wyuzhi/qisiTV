import { Blocks, Images, LibraryBig, PanelsTopLeft, Settings } from "lucide-react";

export const navigationTools = [
    {
        slug: "canvas",
        label: "画布",
        icon: PanelsTopLeft,
        section: "创作空间",
    },
    {
        slug: "assets",
        label: "素材",
        icon: Images,
        section: "创作空间",
    },
    {
        slug: "skills",
        label: "技能库",
        icon: LibraryBig,
        section: "工作台管理",
    },
    {
        slug: "plugins",
        label: "插件",
        icon: Blocks,
        section: "工作台管理",
    },
    {
        slug: "settings",
        label: "设置",
        icon: Settings,
        section: "工作台管理",
    },
] as const;

export type NavigationToolSlug = (typeof navigationTools)[number]["slug"];
