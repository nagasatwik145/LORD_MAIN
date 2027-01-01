import {
  BarChart3,
  Bell,
  Calendar,
  Crown,
  FileText,
  FolderOpen,
  GraduationCap,
  Gamepad2,
  Users,
  LayoutDashboard,
  MessageSquare,
  Brain,
  Sparkles,
  Settings,
  Scale,
  Target,
  HeartPulse,
  TerminalSquare,
} from "lucide-react";

/** Full navigation available on the website. */
export const APP_NAVIGATION = [
  { to: "/chat", label: "Home", icon: MessageSquare },
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/command-center", label: "Daily Briefing", icon: Bell },
  { to: "/projects", label: "Projects", icon: FolderOpen },
  { to: "/anything-studio", label: "Anything Studio", icon: Sparkles },
  { to: "/developer-lab", label: "Developer Lab", icon: TerminalSquare },
  { to: "/memory", label: "Memory & Knowledge", icon: Brain },
  { to: "/what-if", label: "What-If Lab", icon: Scale },
  { to: "/study", label: "Study", icon: GraduationCap },
  { to: "/create-apka-jalwa", label: "LORD WorldForge", icon: Gamepad2 },
  { to: "/community", label: "Community", icon: Users },
  { to: "/calendar", label: "Calendar", icon: Calendar },
  { to: "/tasks", label: "Tasks & Notifications", icon: Target },
  { to: "/documents", label: "Documents", icon: FileText },
  { to: "/statistics", label: "Statistics", icon: BarChart3 },
  { to: "/observability", label: "Health Center", icon: HeartPulse },
  { to: "/upgrade", label: "LORD Pro", icon: Crown },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

/** Exactly seven approved sections for Android navigation. */
export const ANDROID_NAVIGATION = [
  { to: "/chat", label: "Home", icon: MessageSquare },
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/memory", label: "Memory", icon: Brain },
  { to: "/command-center", label: "Command Center", icon: Bell },
  { to: "/study", label: "Study", icon: GraduationCap },
  { to: "/calendar", label: "Calendar", icon: Calendar },
  { to: "/tasks", label: "Tasks", icon: Target },
] as const;

const activeNavigation =
  typeof window !== "undefined" &&
  (
    window as unknown as { Capacitor?: { isNativePlatform: () => boolean } }
  ).Capacitor?.isNativePlatform()
    ? ANDROID_NAVIGATION
    : APP_NAVIGATION;

export const PRIMARY_NAVIGATION = ANDROID_NAVIGATION.filter(({ to }) =>
  ["/chat", "/dashboard", "/study"].includes(to),
);

export const SECONDARY_NAVIGATION = ANDROID_NAVIGATION.filter(
  (item) => !PRIMARY_NAVIGATION.some((primary) => primary.to === item.to),
);
