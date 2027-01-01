import { Link } from "@tanstack/react-router";
import { ArrowRight, Clock3 } from "lucide-react";
import { AppShell } from "@/components/lord/AppShell";

export function ComingSoonPage({ title }: { title: string }) {
  return (
    <AppShell>
      <section className="mx-auto flex min-h-[60vh] max-w-3xl items-center justify-center py-12">
        <div className="w-full rounded-3xl border border-primary/20 bg-card/70 p-8 text-center shadow-[0_24px_80px_rgba(0,0,0,0.22)] backdrop-blur-xl sm:p-12">
          <span className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-primary/25 bg-primary/10 text-primary">
            <Clock3 className="h-6 w-6" aria-hidden="true" />
          </span>
          <p className="mt-6 font-mono text-xs font-semibold uppercase tracking-[0.22em] text-primary">
            Coming soon
          </p>
          <h1 className="mt-3 font-display text-3xl font-semibold tracking-tight sm:text-4xl">
            {title}
          </h1>
          <p className="mx-auto mt-4 max-w-lg text-sm leading-7 text-muted-foreground sm:text-base">
            This space is on the way. Check back soon for updates.
          </p>
          <Link
            to="/experience"
            className="mt-8 inline-flex min-h-11 items-center gap-2 rounded-xl border border-border bg-background/60 px-4 text-sm font-medium text-foreground transition hover:border-primary/40 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Back to LORD AI <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </div>
      </section>
    </AppShell>
  );
}
