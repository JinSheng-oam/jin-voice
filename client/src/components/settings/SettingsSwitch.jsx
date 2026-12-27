const switchButtonStyle = {
    width: '48px',
    minHeight: '44px',
    padding: 0,
    flexShrink: 0,
    border: 'none',
    background: 'transparent',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer'
};

const switchTrackStyle = {
    width: '48px',
    height: '26px',
    borderRadius: '13px',
    position: 'relative',
    display: 'block',
    transition: 'background 0.2s ease'
};

const SettingsSwitch = ({ label, checked, onChange, disabled = false }) => (
    <button
        type="button"
        role="switch"
        aria-checked={Boolean(checked)}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange?.(!checked)}
        style={{
            ...switchButtonStyle,
            cursor: disabled ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.55 : 1
        }}
    >
        <span
            aria-hidden="true"
            style={{
                ...switchTrackStyle,
                background: checked
                    ? 'linear-gradient(135deg, #22c55e, #16a34a)'
                    : 'var(--border-moderate)'
            }}
        >
            <span
                style={{
                    width: '20px',
                    height: '20px',
                    borderRadius: '50%',
                    background: '#fff',
                    position: 'absolute',
                    top: '3px',
                    left: checked ? '25px' : '3px',
                    transition: 'left 0.2s ease'
                }}
            />
        </span>
    </button>
);

export default SettingsSwitch;
