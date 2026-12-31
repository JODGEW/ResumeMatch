import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { siteConfig } from '../config/site';
import {
  cycleThemePreference,
  nextThemeLabel,
  nextThemePreference,
  useThemePreference,
} from '../utils/theme';
import { ThemeIcon, ThemeToggle } from './ThemeToggle';
import { LogoMark } from './LogoMark';
import { LandingFooter } from '../pages/landing/LandingFooter';
import { TrustCheckIcon } from '../pages/landing/icons';
import './LegalLayout.css';

export type LegalTocItem = { id: string; label: string };

const pageLinks = [
  { to: '/support', label: 'Support' },
  { to: '/privacy', label: 'Privacy' },
  { to: '/terms', label: 'Terms' },
];

type LegalLayoutProps = {
  eyebrow: string;
  title: string;
  intro: string;
  chips: string[];
  toc: LegalTocItem[];
  /** Omit for the site default; pass null on pages that carry no revision date. */
  lastUpdated?: string | null;
  /** Heading of the closing CTA card; each page has its own (Claude Design v2). */
  ctaTitle: string;
  children: ReactNode;
};

export function LegalLayout({ eyebrow, title, intro, chips, toc, lastUpdated, ctaTitle, children }: LegalLayoutProps) {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const themePref = useThemePreference();
  const [menuOpen, setMenuOpen] = useState(false);
  // The nav button is this page's "Sign in" equivalent, so it stays on /login.
  const actionHref = user ? '/upload' : '/login';
  const actionLabel = user ? 'Open app' : 'Sign in';
  // The nav and closing CTAs are "start using it" entry points: a signed-out
  // visitor has no account yet, so they open signup, matching Landing and the
  // shared footer.
  const ctaHref = user ? '/upload' : '/signup';
  const [activeId, setActiveId] = useState(toc[0]?.id);
  const tocNavRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const sections = toc
      .map((item) => document.getElementById(item.id))
      .filter((el): el is HTMLElement => el !== null);
    if (sections.length === 0) return;

    // Scrollspy parameters from the design bundle: a section is "active" when
    // it enters the band between the sticky nav and the upper third of the viewport.
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActiveId(visible[0].target.id);
      },
      { rootMargin: '-88px 0px -68% 0px', threshold: 0 },
    );
    sections.forEach((section) => observer.observe(section));
    return () => observer.disconnect();
  }, [toc]);

  // Below 767px the TOC is a horizontally scrolling chip row, so the active chip
  // can sit off-screen. Only scroll when the row actually overflows — on desktop
  // the nav is a vertical column and must not be touched.
  useEffect(() => {
    const nav = tocNavRef.current;
    if (!nav || nav.scrollWidth <= nav.clientWidth + 4) return;
    const chip = nav.querySelector<HTMLAnchorElement>('a[aria-current="true"]');
    if (!chip) return;
    const target = chip.offsetLeft - (nav.clientWidth - chip.offsetWidth) / 2;
    nav.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
  }, [activeId]);

  return (
    <div className="legal-page">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <header className="legal-nav">
        <div className="legal-nav__inner">
          <Link to="/" className="legal-nav__brand" aria-label={`${siteConfig.name} home`}>
            <LogoMark />
            <span>{siteConfig.name}</span>
          </Link>
          <nav className="legal-nav__links" aria-label="Help and legal">
            {pageLinks.map((link) => (
              <Link key={link.to} to={link.to} aria-current={pathname === link.to ? 'page' : undefined}>
                {link.label}
              </Link>
            ))}
          </nav>
          <div className="legal-nav__spacer" />
          <Link to={actionHref} className="legal-btn legal-btn--ghost">
            {actionLabel}
          </Link>
          <Link to={ctaHref} className="legal-btn legal-btn--solid" aria-label="Analyze my resume">
            <span className="legal-nav__cta-full">Analyze my resume</span>
            <span className="legal-nav__cta-short">Analyze</span>
          </Link>
          <ThemeToggle />
          <button
            type="button"
            className="legal-nav__menu-btn"
            aria-expanded={menuOpen}
            aria-controls="legal-mobile-nav"
            aria-label={menuOpen ? 'Close navigation menu' : 'Open navigation menu'}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <span aria-hidden="true" />
            <span aria-hidden="true" />
            <span aria-hidden="true" />
          </button>
        </div>

        {menuOpen && (
          <nav id="legal-mobile-nav" className="legal-nav__mobile" aria-label="Site menu">
            {pageLinks.map((link) => (
              <Link
                key={link.to}
                to={link.to}
                aria-current={pathname === link.to ? 'page' : undefined}
                onClick={() => setMenuOpen(false)}
              >
                {link.label}
              </Link>
            ))}
            <Link to={actionHref} className="legal-nav__mobile-signin" onClick={() => setMenuOpen(false)}>
              {actionLabel}
            </Link>
            <button type="button" className="legal-nav__mobile-theme" onClick={cycleThemePreference}>
              <ThemeIcon preference={nextThemePreference(themePref)} size={16} />
              {nextThemeLabel(themePref)}
            </button>
          </nav>
        )}
      </header>

      <main id="main-content" tabIndex={-1}>
        <header className="legal-hero">
          <div className="legal-hero__glow" aria-hidden="true" />
          <div className="legal-hero__inner">
            <div className="legal-eyebrow">{eyebrow}</div>
            <h1>{title}</h1>
            <p className="legal-intro">{intro}</p>
            <div className="legal-chips">
              {chips.map((chip) => (
                <span key={chip} className="legal-chip">
                  <TrustCheckIcon />
                  {chip}
                </span>
              ))}
            </div>
            {lastUpdated !== null && (
              <div className="legal-updated">
                Last updated {lastUpdated ?? siteConfig.legalLastUpdated}
              </div>
            )}
          </div>
        </header>

        <div className="legal-body">
          <aside className="legal-toc">
            <div className="legal-toc__label">On this page</div>
            <nav aria-label="On this page" ref={tocNavRef}>
              {toc.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  className={activeId === item.id ? 'is-active' : undefined}
                  aria-current={activeId === item.id ? 'true' : undefined}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          </aside>
          <div className="legal-sections">{children}</div>
        </div>

        <section className="legal-cta">
          <div className="legal-cta__card">
            <div className="legal-cta__glow" aria-hidden="true" />
            <div className="legal-cta__hairline" aria-hidden="true" />
            <div className="legal-cta__content">
              <h2>{ctaTitle}</h2>
              <p>Analyze your resume against a real job description, then practice for the same role.</p>
              <Link to={ctaHref} className="legal-btn legal-btn--primary">
                Analyze my resume
              </Link>
            </div>
          </div>
        </section>
      </main>

      <LandingFooter />
    </div>
  );
}
