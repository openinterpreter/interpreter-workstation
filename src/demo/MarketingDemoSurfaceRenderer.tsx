import { useState } from 'react';
import { OnboardingProvider } from '../components/onboarding/OnboardingContext';
import { ModelSetupScreen } from '../components/onboarding/screens/ModelSetupScreen';
import { ChromeExtensionScreen } from '../components/onboarding/screens/ChromeExtensionScreen';
import { PluginsOnboardingScreen } from '../components/onboarding/screens/PluginsOnboardingScreen';
import type { MarketingDemoSurface } from './marketingDemo';

interface MarketingDemoSurfaceRendererProps {
  surface: MarketingDemoSurface;
}

function DemoSurfaceShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-screen w-screen items-center justify-center overflow-hidden bg-[var(--oa-bg-app)] p-6">
      <div
        className="flex h-full max-h-[640px] w-full max-w-[920px] flex-col overflow-hidden rounded-[var(--oa-radius-24)]"
        style={{
          border: 'var(--border-width) solid color-mix(in srgb, var(--oa-border) 82%, transparent)',
          backgroundColor: 'color-mix(in srgb, var(--oa-bg-app) 94%, transparent)',
          boxShadow: '0 18px 48px -30px var(--shadow-color)',
        }}
      >
        <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

export function MarketingDemoSurfaceRenderer({
  surface,
}: MarketingDemoSurfaceRendererProps) {
  const [, setDone] = useState(false);

  return (
    <OnboardingProvider totalSteps={1}>
      <DemoSurfaceShell>
        {surface === 'onboarding-models' ? (
          <ModelSetupScreen onComplete={() => setDone(true)} />
        ) : null}
        {surface === 'onboarding-chrome-extension' ? (
          <ChromeExtensionScreen onNext={() => setDone(true)} />
        ) : null}
        {surface === 'onboarding-plugins' ? (
          <PluginsOnboardingScreen onNext={() => setDone(true)} />
        ) : null}
      </DemoSurfaceShell>
    </OnboardingProvider>
  );
}
