import { Link } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { AppShell } from "@/components/lord/AppShell";
import "./ComingSoonPage.css";

export function ComingSoonPage({ title }: { title: string }) {
  return (
    <AppShell>
      <section className="coming-soon-scene" aria-labelledby="coming-soon-title">
        <div className="coming-soon-grid" aria-hidden="true" />
        <div className="coming-soon-atmosphere coming-soon-atmosphere-one" aria-hidden="true" />
        <div className="coming-soon-atmosphere coming-soon-atmosphere-two" aria-hidden="true" />

        <div className="coming-soon-layout">
          <div className="coming-soon-visual" role="img" aria-label="LORD AI orbital core">
            <div className="coming-soon-visual-frame">
              <svg
                className="coming-soon-orbital-art"
                viewBox="0 0 520 520"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <defs>
                  <radialGradient
                    id="comingCore"
                    cx="0"
                    cy="0"
                    r="1"
                    gradientTransform="translate(260 260) rotate(90) scale(128)"
                  >
                    <stop stopColor="#9BE8FF" stopOpacity=".92" />
                    <stop offset=".28" stopColor="#3188FF" stopOpacity=".68" />
                    <stop offset=".7" stopColor="#1740A1" stopOpacity=".22" />
                    <stop offset="1" stopColor="#0A1731" stopOpacity="0" />
                  </radialGradient>
                  <linearGradient
                    id="comingOrbit"
                    x1="102"
                    y1="131"
                    x2="420"
                    y2="391"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop stopColor="#58B8FF" stopOpacity=".16" />
                    <stop offset=".24" stopColor="#55E4E5" stopOpacity=".82" />
                    <stop offset=".54" stopColor="#8B82FF" stopOpacity=".76" />
                    <stop offset=".78" stopColor="#C487FF" stopOpacity=".7" />
                    <stop offset="1" stopColor="#68B7FF" stopOpacity=".16" />
                  </linearGradient>
                  <linearGradient
                    id="comingLetter"
                    x1="233"
                    y1="216"
                    x2="292"
                    y2="301"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop stopColor="#E5FCFF" />
                    <stop offset=".46" stopColor="#72E6FF" />
                    <stop offset="1" stopColor="#669CFF" />
                  </linearGradient>
                  <filter
                    id="comingBlur"
                    x="60"
                    y="60"
                    width="400"
                    height="400"
                    filterUnits="userSpaceOnUse"
                  >
                    <feGaussianBlur stdDeviation="22" />
                  </filter>
                  <filter
                    id="comingLetterGlow"
                    x="212"
                    y="200"
                    width="96"
                    height="128"
                    colorInterpolationFilters="sRGB"
                  >
                    <feGaussianBlur in="SourceAlpha" stdDeviation="5" result="blur" />
                    <feFlood floodColor="#55DFFF" floodOpacity=".68" result="glowColor" />
                    <feComposite in="glowColor" in2="blur" operator="in" result="glow" />
                    <feMerge>
                      <feMergeNode in="glow" />
                      <feMergeNode in="SourceGraphic" />
                    </feMerge>
                  </filter>
                </defs>
                <circle cx="260" cy="260" r="168" stroke="#8AB7FF" strokeOpacity=".09" />
                <circle
                  cx="260"
                  cy="260"
                  r="208"
                  stroke="#8AB7FF"
                  strokeOpacity=".06"
                  strokeDasharray="2 10"
                />
                <circle
                  cx="260"
                  cy="260"
                  r="98"
                  fill="#287BFF"
                  fillOpacity=".2"
                  filter="url(#comingBlur)"
                />
                <circle cx="260" cy="260" r="92" fill="url(#comingCore)" />
                <circle cx="260" cy="260" r="63" stroke="#A6E8FF" strokeOpacity=".34" />
                <circle
                  cx="260"
                  cy="260"
                  r="49"
                  fill="#0A1730"
                  fillOpacity=".72"
                  stroke="#A9E6FF"
                  strokeOpacity=".34"
                />
                <text
                  x="260"
                  y="260"
                  textAnchor="middle"
                  dominantBaseline="central"
                  fontFamily="Inter, Arial, sans-serif"
                  fontSize="84"
                  fontWeight="750"
                  letterSpacing="-5"
                  fill="url(#comingLetter)"
                  filter="url(#comingLetterGlow)"
                >
                  L
                </text>
                <g className="coming-orbit coming-orbit-a">
                  <ellipse
                    cx="260"
                    cy="260"
                    rx="190"
                    ry="75"
                    transform="rotate(-34 260 260)"
                    stroke="url(#comingOrbit)"
                    strokeWidth="1.4"
                  />
                  <circle cx="421" cy="153" r="5" fill="#9CEBFF" />
                  <circle cx="421" cy="153" r="12" fill="#50CFFF" fillOpacity=".18" />
                  <circle
                    className="coming-orbit-particle coming-orbit-particle-cyan"
                    cx="302"
                    cy="322"
                    r="3.1"
                  />
                  <circle
                    className="coming-orbit-particle coming-orbit-particle-violet"
                    cx="102"
                    cy="366"
                    r="2.2"
                  />
                </g>
                <g className="coming-orbit coming-orbit-b">
                  <ellipse
                    cx="260"
                    cy="260"
                    rx="184"
                    ry="66"
                    transform="rotate(39 260 260)"
                    stroke="#76A8FF"
                    strokeOpacity=".55"
                    strokeWidth="1.1"
                  />
                  <circle cx="395" cy="367" r="3.5" fill="#A9B6FF" />
                  <circle
                    className="coming-orbit-particle coming-orbit-particle-blue"
                    cx="350"
                    cy="195"
                    r="2.6"
                  />
                  <circle
                    className="coming-orbit-particle coming-orbit-particle-magenta"
                    cx="195"
                    cy="321"
                    r="2"
                  />
                </g>
                <path
                  d="M260 52V86M260 434V468M52 260H86M434 260H468"
                  stroke="#86BAFF"
                  strokeOpacity=".24"
                />
                <circle cx="260" cy="52" r="2" fill="#91DDFF" fillOpacity=".7" />
                <circle cx="468" cy="260" r="2" fill="#91DDFF" fillOpacity=".7" />
              </svg>
              <span className="coming-soon-coordinate coming-soon-coordinate-top">
                LORD / CORE 01
              </span>
              <span className="coming-soon-coordinate coming-soon-coordinate-bottom">
                INTELLIGENCE IN FORMATION
              </span>
              <span className="coming-soon-visual-caption">A new capability is taking shape</span>
            </div>
          </div>

          <div className="coming-soon-copy">
            <div className="coming-soon-kicker">
              <span className="coming-soon-status-dot" aria-hidden="true" />
              <span>Coming soon</span>
              <span className="coming-soon-kicker-divider" aria-hidden="true">
                /
              </span>
              <span className="coming-soon-kicker-brand">LORD AI</span>
            </div>

            <p className="coming-soon-overline">A new space for what comes next</p>
            <h1 id="coming-soon-title" className="coming-soon-title">
              {title}
            </h1>
            <h2 className="coming-soon-headline">Something extraordinary is taking shape.</h2>
            <p className="coming-soon-description">
              We&apos;re preparing a new experience for LORD AI. This space will become available in
              a future update.
            </p>

            <Link to="/experience" className="coming-soon-back-link">
              <span>Back to LORD AI</span>
              <span className="coming-soon-link-icon" aria-hidden="true">
                <ArrowUpRight className="h-4 w-4" />
              </span>
            </Link>

            <div className="coming-soon-footer-mark" aria-hidden="true">
              <span />
              <span />
              <span />
              <span className="coming-soon-footer-label">Intelligence beyond assistance</span>
            </div>
          </div>
        </div>
      </section>
    </AppShell>
  );
}
