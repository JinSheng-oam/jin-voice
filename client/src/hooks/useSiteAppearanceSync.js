import { useEffect } from 'react';
import { apiRequest } from '../lib/apiClient';
import { resolveApiAssetUrl } from '../lib/connectionConfig';
import { defaultSiteAppearance } from '../stores/useUIStore';

export const useSiteAppearanceSync = ({ socket, theme, siteAppearance, setSiteAppearance }) => {
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

    const applyTheme = () => {
      const resolvedTheme = theme === 'system'
        ? (mediaQuery.matches ? 'dark' : 'light')
        : theme;

      document.documentElement.setAttribute('data-theme', resolvedTheme);
      document.body.setAttribute('data-theme', resolvedTheme);
      document.documentElement.style.colorScheme = resolvedTheme;
      document.body.style.colorScheme = resolvedTheme;
    };

    applyTheme();

    if (theme !== 'system') {
      return undefined;
    }

    mediaQuery.addEventListener('change', applyTheme);
    return () => mediaQuery.removeEventListener('change', applyTheme);
  }, [theme]);

  useEffect(() => {
    let cancelled = false;

    const loadSiteAppearance = async () => {
      try {
        const data = await apiRequest('/api/site-appearance');
        if (!cancelled && data.appearance) {
          setSiteAppearance(data.appearance);
        }
      } catch {
        if (!cancelled) {
          setSiteAppearance(defaultSiteAppearance);
        }
      }
    };

    void loadSiteAppearance();

    return () => {
      cancelled = true;
    };
  }, [setSiteAppearance]);

  useEffect(() => {
    if (!socket) return undefined;

    const handleSiteAppearanceUpdated = (nextAppearance) => {
      setSiteAppearance(nextAppearance || defaultSiteAppearance);
    };

    socket.on('siteAppearanceUpdated', handleSiteAppearanceUpdated);

    return () => {
      socket.off('siteAppearanceUpdated', handleSiteAppearanceUpdated);
    };
  }, [setSiteAppearance, socket]);

  useEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    const backgroundMode = siteAppearance?.backgroundMode || 'preset';
    const backgroundPreset = siteAppearance?.backgroundPreset || 'aurora';
    const backgroundImageUrl = resolveApiAssetUrl(siteAppearance?.backgroundImageUrl || '').trim();
    const imageValue = backgroundImageUrl && siteAppearance?.backgroundMediaType !== 'video'
      ? `url("${backgroundImageUrl.replace(/"/g, '\\"')}")`
      : 'none';
    const panelTransparency = Math.max(0, Math.min(100, siteAppearance?.panelOpacity ?? 8)) / 100;
    const panelSurfaceOpacity = Math.max(0, (1 - panelTransparency) * 0.1);
    const panelSoftOpacity = Math.min(panelSurfaceOpacity + 0.028, 0.12);
    const panelBorderOpacity = Math.max(0.04, Math.min(panelSurfaceOpacity + 0.038, 0.16));
    const panelGlowOpacity = Math.min((siteAppearance?.panelGlow ?? 12) / 100, 0.36);

    root.setAttribute('data-background-mode', backgroundMode);
    body.setAttribute('data-background-mode', backgroundMode);
    root.setAttribute('data-background', backgroundPreset);
    body.setAttribute('data-background', backgroundPreset);
    root.style.setProperty('--site-background-image-url', imageValue);
    root.style.setProperty('--site-background-blur', `${siteAppearance?.backgroundBlur ?? 16}px`);
    root.style.setProperty('--site-background-opacity', `${(siteAppearance?.backgroundOpacity ?? 68) / 100}`);
    root.style.setProperty('--site-panel-surface-opacity', `${panelSurfaceOpacity}`);
    root.style.setProperty('--site-panel-soft-opacity', `${panelSoftOpacity}`);
    root.style.setProperty('--site-panel-border-opacity', `${panelBorderOpacity}`);
    root.style.setProperty('--site-panel-blur', `${siteAppearance?.panelBlur ?? 22}px`);
    root.style.setProperty('--site-panel-glow-opacity', `${panelGlowOpacity}`);

    root.style.setProperty('--lg-opacity', `${(siteAppearance?.lgOpacity ?? 12) / 100}`);
    root.style.setProperty('--lg-blur', `${siteAppearance?.lgBlur ?? 24}px`);
    root.style.setProperty('--lg-saturation', `${(siteAppearance?.lgSaturation ?? 120) / 100}`);
    root.style.setProperty('--lg-brightness', `${(siteAppearance?.lgBrightness ?? 110) / 100}`);
    const applyLiquidGlassThemeTokens = (currentTheme) => {
      const isLight = currentTheme === 'light';
      const edgeTop = (siteAppearance?.lgEdgeHighlight ?? 25) / 100;
      const edgeBottom = (siteAppearance?.lgEdgeHighlightBottom ?? 5) / 100;
      const innerGlow = (siteAppearance?.lgInnerGlow ?? 15) / 100;
      const insetShadow = (siteAppearance?.lgInsetShadow ?? 20) / 100;
      const outerShadow = (siteAppearance?.lgOuterShadow ?? 30) / 100;
      root.style.setProperty('--lg-edge-highlight', isLight ? `rgba(255, 255, 255, ${Math.max(0.6, edgeTop)})` : `rgba(255, 255, 255, ${edgeTop})`);
      root.style.setProperty('--lg-edge-highlight-bottom', isLight ? `rgba(16, 34, 58, ${Math.min(0.12, Math.max(0.05, edgeBottom))})` : `rgba(255, 255, 255, ${edgeBottom})`);
      root.style.setProperty('--lg-inner-glow', isLight ? `rgba(255, 255, 255, ${Math.max(0.45, innerGlow)})` : `rgba(255, 255, 255, ${innerGlow})`);
      root.style.setProperty('--lg-inset-shadow', isLight ? `rgba(16, 34, 58, ${Math.min(0.08, insetShadow * 0.35)})` : `rgba(0, 0, 0, ${insetShadow})`);
      root.style.setProperty('--lg-outer-shadow', isLight ? `rgba(61, 88, 111, ${Math.min(0.18, outerShadow * 0.5)})` : `rgba(0, 0, 0, ${outerShadow})`);
    };
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const resolvedTheme = theme === 'system' ? (mediaQuery.matches ? 'dark' : 'light') : theme;
    applyLiquidGlassThemeTokens(resolvedTheme);
    const handleSchemeChange = () => {
      if (theme === 'system') applyLiquidGlassThemeTokens(mediaQuery.matches ? 'dark' : 'light');
    };
    mediaQuery.addEventListener('change', handleSchemeChange);

    return () => {
      mediaQuery.removeEventListener('change', handleSchemeChange);
      root.style.removeProperty('--site-background-image-url');
      root.style.removeProperty('--site-background-blur');
      root.style.removeProperty('--site-background-opacity');
      root.style.removeProperty('--site-panel-surface-opacity');
      root.style.removeProperty('--site-panel-soft-opacity');
      root.style.removeProperty('--site-panel-border-opacity');
      root.style.removeProperty('--site-panel-blur');
      root.style.removeProperty('--site-panel-glow-opacity');

      root.style.removeProperty('--lg-opacity');
      root.style.removeProperty('--lg-blur');
      root.style.removeProperty('--lg-saturation');
      root.style.removeProperty('--lg-brightness');
      root.style.removeProperty('--lg-edge-highlight');
      root.style.removeProperty('--lg-edge-highlight-bottom');
      root.style.removeProperty('--lg-inner-glow');
      root.style.removeProperty('--lg-inset-shadow');
      root.style.removeProperty('--lg-outer-shadow');
    };
  }, [siteAppearance, theme]);
};
