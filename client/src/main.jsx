import { createRoot } from 'react-dom/client'
import './styles/core/variables.css'
import './styles/core/reset.css'
import './styles/components/buttons.css'
import './styles/components/forms.css'
import './styles/components/badges.css'
import './styles/index.css'
import './styles/components/dropdown-select.css'
import './styles/layout/main-layout.css'
import './styles/layout/channel-members.css'
import './styles/layout/chat.css'
import './styles/layout/room-lobby.css'
import './styles/layout/workspace-responsive.css'
import './styles/layout/prejoin.css'
import './styles/layout/theme-overrides.css'
import './styles/layout/appearance-settings.css'
import './styles/layout/liquid-glass-settings.css'
import './styles/layout/theme-responsive.css'
import './styles/layout/liquid-glass.css'
import App from './App.jsx'
import { AuthProvider } from './AuthContext'
import { ContextProvider } from './SocketContext'
import AppDialog from './components/AppDialog.jsx'
import AppErrorBoundary from './components/AppErrorBoundary.jsx'

createRoot(document.getElementById('root')).render(
  <AppErrorBoundary>
    <AuthProvider>
      <ContextProvider>
        <App />
        <AppDialog />
      </ContextProvider>
    </AuthProvider>
  </AppErrorBoundary>,
)
