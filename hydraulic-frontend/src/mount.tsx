import ReactDOM, { Root } from 'react-dom/client';
import App from './App';
import { UnifiedShell } from './components/shell/UnifiedShell';
import { HydraulicHostProps } from './context/HostContext';
import { registerHostToast } from './utils/notify';
import './index.css';

let activeRoot: Root | null = null;
let activeContainer: HTMLElement | null = null;
let lastHostProps: HydraulicHostProps | null = null;
let unifiedRoot: Root | null = null;
let unifiedContainer: HTMLElement | null = null;

function renderWithHost(hostProps: HydraulicHostProps): void {
  if (!activeRoot) return;
  lastHostProps = hostProps;
  registerHostToast(hostProps.toast || null);
  activeRoot.render(<App host={hostProps} />);
}

export function mount(container: HTMLElement, hostProps: HydraulicHostProps): void {
  if (!container) return;
  if (activeRoot && activeContainer === container) {
    renderWithHost(hostProps);
    return;
  }
  if (activeRoot) {
    try {
      activeRoot.unmount();
    } catch (_) {}
    activeRoot = null;
    activeContainer = null;
  }
  activeContainer = container;
  activeRoot = ReactDOM.createRoot(container);
  renderWithHost(hostProps);
}

export function mountUnified(container: HTMLElement): void {
  if (!container) return;
  if (unifiedRoot && unifiedContainer === container) return;
  if (unifiedRoot) unifiedRoot.unmount();
  unifiedContainer = container;
  unifiedRoot = ReactDOM.createRoot(container);
  unifiedRoot.render(<UnifiedShell />);
}

export function unmountUnified(): void {
  if (unifiedRoot) unifiedRoot.unmount();
  unifiedRoot = null;
  unifiedContainer = null;
}

export function update(nextProps: Partial<HydraulicHostProps>): void {
  if (!activeRoot || !lastHostProps) return;
  renderWithHost({ ...lastHostProps, ...nextProps });
}

export function unmount(): void {
  if (activeRoot) {
    try {
      activeRoot.unmount();
    } catch (_) {}
    activeRoot = null;
  }
  activeContainer = null;
  lastHostProps = null;
  registerHostToast(null);
}
