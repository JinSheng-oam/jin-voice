import { FiCheck, FiImage, FiMonitor } from 'react-icons/fi';
import LiquidGlassSettings from './LiquidGlassSettings';
import BackgroundMediaLibrary from './BackgroundMediaLibrary';
import { helperTextStyle, sectionCardStyle } from './settingsStyles';

const AppearanceSettingsSection = ({ model }) => {
    const { adminError, backgroundOptions, isAdmin, saveSiteAppearance, setTheme, siteAppearanceDraft,
        siteAppearanceReady, siteAppearanceSaving, theme, updateSiteAppearanceDraft } = model;
    return (
        <div className="appearance-settings">
            <section id="appearance-theme" className="appearance-section">
                <div className="appearance-section__heading">
                    <span className="appearance-section__icon"><FiMonitor size={16} /></span>
                    <div>
                        <h4>主题设置</h4>
                        <p>仅影响当前设备，可随时切换。</p>
                    </div>
                </div>

                <div className="appearance-theme-options">
                    {[
                        { id: 'dark', label: '深色模式', description: '弱光与夜间', color: '#1e1f22' },
                        { id: 'light', label: '浅色模式', description: '明亮环境', color: '#ffffff' },
                        { id: 'system', label: '跟随系统', description: '自动同步', color: '#475569' }
                    ].map((opt) => (
                        <button
                            key={opt.id}
                            type="button"
                            onClick={() => setTheme(opt.id)}
                            className={`appearance-theme-option ${theme === opt.id ? 'selected' : ''}`}
                            aria-pressed={theme === opt.id}
                        >
                            <span className="appearance-theme-option__swatch" style={{ background: opt.color }} />
                            <span className="appearance-theme-option__copy">
                                <strong>{opt.label}</strong>
                                <small>{opt.description}</small>
                            </span>
                            <span className="appearance-theme-option__check" aria-hidden="true">
                                {theme === opt.id && <FiCheck size={15} />}
                            </span>
                        </button>
                    ))}
                </div>
            </section>

                {isAdmin && !siteAppearanceReady && (
                    <section id="appearance-background" role="status" style={{ marginTop: '32px' }}>
                        {adminError || '正在加载站点背景…'}
                    </section>
                )}

                {isAdmin && siteAppearanceReady && (
                    <section id="appearance-background" style={{ marginTop: '32px' }}>
                                        <div style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '16px',
                                            marginBottom: '20px'
                                        }}>
                                            <div style={{
                                                display: 'flex',
                                                alignItems: 'center',
                                                gap: '10px'
                                            }}>
                                                <div style={{
                                                    width: '32px',
                                                    height: '32px',
                                                    borderRadius: '10px',
                                                    background: 'linear-gradient(135deg, #0ea5e9 0%, #14b8a6 100%)',
                                                    display: 'flex',
                                                    alignItems: 'center',
                                                    justifyContent: 'center'
                                                }}>
                                                    <FiImage size={16} color="#fff" />
                                                </div>
                                                <span style={{ fontSize: '15px', fontWeight: '600' }}>站点背景</span>
                                            </div>
                                        </div>

                                        <div style={sectionCardStyle}>
                                            <p style={{ ...helperTextStyle, marginTop: 0, marginBottom: '16px' }}>
                                                这里配置的是整站统一的玻璃背景风格，普通成员会看到最终效果，但不会看到或修改这些控制项。
                                            </p>

                                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '18px' }}>
                                                {[
                                                    { id: 'preset', label: '使用预设背景' },
                                                    { id: 'media', label: '背景媒体库' }
                                                ].map((option) => (
                                                    <button
                                                        key={option.id}
                                                        type="button"
                                                        disabled={siteAppearanceSaving}
                                                        aria-pressed={siteAppearanceDraft.backgroundMode === option.id}
                                                        onClick={() => {
                                                            updateSiteAppearanceDraft({ backgroundMode: option.id });
                                                            if (option.id === 'preset') {
                                                                void saveSiteAppearance({ backgroundMode: 'preset' }).catch(() => undefined);
                                                            }
                                                        }}
                                                        style={{
                                                            display: 'flex',
                                                            alignItems: 'center',
                                                            justifyContent: 'center',
                                                            minHeight: '48px',
                                                            padding: '0 16px',
                                                            borderRadius: '12px',
                                                            border: siteAppearanceDraft.backgroundMode === option.id ? '2px solid var(--primary)' : '1px solid var(--panel-card-border)',
                                                            background: 'var(--panel-card-surface)',
                                                            color: siteAppearanceDraft.backgroundMode === option.id ? 'var(--text-primary)' : 'var(--text-secondary)',
                                                            fontSize: '13px',
                                                            fontWeight: '600',
                                                            cursor: 'pointer'
                                                        }}
                                                    >
                                                        {option.label}
                                                    </button>
                                                ))}
                                            </div>

                                            {siteAppearanceDraft.backgroundMode === 'preset' && (
                                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                                                {backgroundOptions.map((option) => (
                                                    <button
                                                        key={option.id}
                                                        type="button"
                                                        disabled={siteAppearanceSaving}
                                                        aria-pressed={siteAppearanceDraft.backgroundPreset === option.id}
                                                        onClick={() => {
                                                            const patch = { backgroundMode: 'preset', backgroundPreset: option.id };
                                                            updateSiteAppearanceDraft(patch);
                                                            void saveSiteAppearance(patch).catch(() => undefined);
                                                        }}
                                                        style={{
                                                            display: 'flex',
                                                            flexDirection: 'column',
                                                            alignItems: 'flex-start',
                                                            gap: '10px',
                                                            padding: '14px',
                                                            borderRadius: '12px',
                                                            border: siteAppearanceDraft.backgroundPreset === option.id ? '2px solid var(--primary)' : '1px solid var(--panel-card-border)',
                                                            background: 'var(--panel-card-surface)',
                                                            cursor: 'pointer'
                                                        }}
                                                    >
                                                        <div style={{
                                                            width: '100%',
                                                            height: '74px',
                                                            borderRadius: '10px',
                                                            background: option.preview,
                                                            border: '1px solid var(--panel-card-border)'
                                                        }} />
                                                        <span style={{ fontSize: '13px', color: 'var(--text-primary)', fontWeight: '600' }}>
                                                            {option.label}
                                                        </span>
                                                    </button>
                                                ))}
                                            </div>
                                            )}

                                            {siteAppearanceDraft.backgroundMode === 'media' && (
                                                <BackgroundMediaLibrary
                                                    appearance={siteAppearanceDraft}
                                                    onCommit={saveSiteAppearance}
                                                    saving={siteAppearanceSaving}
                                                />
                                            )}

                                            <div style={{ marginTop: '18px', paddingTop: '18px', borderTop: '1px solid var(--panel-card-border)' }}>
                                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                                                    <label htmlFor="site-background-blur" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>背景模糊</label>
                                                    <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>{siteAppearanceDraft.backgroundBlur}px</span>
                                                </div>
                                                <input
                                                    id="site-background-blur"
                                                    type="range"
                                                    min="0"
                                                    max="40"
                                                    value={siteAppearanceDraft.backgroundBlur}
                                                    onChange={(e) => updateSiteAppearanceDraft({ backgroundBlur: Number(e.target.value) })}
                                                    style={{ width: '100%', '--slider-color': '#0ea5e9' }}
                                                    className="settings-range-input"
                                                />
                                            </div>

                                            <div style={{ marginTop: '18px' }}>
                                                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                                                    <label htmlFor="site-background-opacity" style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>背景透明度</label>
                                                    <span style={{ fontSize: '13px', color: 'var(--text-muted)' }}>{siteAppearanceDraft.backgroundOpacity}%</span>
                                                </div>
                                                <input
                                                    id="site-background-opacity"
                                                    type="range"
                                                    min="0"
                                                    max="100"
                                                    value={siteAppearanceDraft.backgroundOpacity}
                                                    onChange={(e) => updateSiteAppearanceDraft({ backgroundOpacity: Number(e.target.value) })}
                                                    style={{ width: '100%', '--slider-color': '#14b8a6' }}
                                                    className="settings-range-input"
                                                />
                                            </div>

                                            <LiquidGlassSettings
                                                appearance={siteAppearanceDraft}
                                                onChange={updateSiteAppearanceDraft}
                                            />
                                            <div style={{
                                                marginTop: '22px',
                                                paddingTop: '18px',
                                                borderTop: '1px solid var(--panel-card-border)',
                                                display: 'flex',
                                                justifyContent: 'flex-end'
                                            }}>
                                                <button
                                                    type="button"
                                                    className="btn btn-primary"
                                                    disabled={siteAppearanceSaving}
                                                    onClick={() => void saveSiteAppearance().catch(() => undefined)}
                                                >
                                                    {siteAppearanceSaving ? '保存中...' : '保存背景'}
                                                </button>
                                            </div>
                                            {adminError && <p role="alert" style={{ color: 'var(--danger)' }}>{adminError}</p>}
                                        </div>
                    </section>
                )}
            </div>
    );
};

export default AppearanceSettingsSection;
