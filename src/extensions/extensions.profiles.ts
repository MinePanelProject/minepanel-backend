import { APPROVED_MINECRAFT_IMAGE } from 'src/docker/docker.service';
import type { ExtensionProfilePin, ExtensionProfileProvider } from './extensions-control';

/**
 * Gate A pinned extension profiles. Each tuple is independently qualified on
 * disposable Docker (startup/scan/remap + mc-health readiness) before it is
 * listed here; unproved profiles must stay out of this map.
 */
export const EXTENSIONS_PINNED_IMAGE = APPROVED_MINECRAFT_IMAGE;

export const SUPPORTED_EXTENSION_PROFILES: Readonly<
  Record<ExtensionProfileProvider, ExtensionProfilePin>
> = Object.freeze({
  paper: Object.freeze({
    provider: 'paper',
    minecraftVersion: '1.21.1',
    loaderVersion: 'paper-133',
    jvmVersion: 'jdk-25.0.4+7',
    image: EXTENSIONS_PINNED_IMAGE,
    platform: 'linux/arm64',
  }),
  fabric: Object.freeze({
    provider: 'fabric',
    minecraftVersion: '1.21.1',
    loaderVersion: 'fabric-loader-0.20.1',
    jvmVersion: 'jdk-25.0.4+7',
    image: EXTENSIONS_PINNED_IMAGE,
    platform: 'linux/arm64',
  }),
});

export const profileProviderForServerProvider = (
  provider: string,
): ExtensionProfileProvider | null => {
  if (provider === 'PAPER') return 'paper';
  if (provider === 'FABRIC') return 'fabric';
  return null;
};

export const sameExtensionProfile = (a: ExtensionProfilePin, b: ExtensionProfilePin): boolean =>
  a.provider === b.provider &&
  a.minecraftVersion === b.minecraftVersion &&
  a.loaderVersion === b.loaderVersion &&
  a.jvmVersion === b.jvmVersion &&
  a.image === b.image &&
  a.platform === b.platform;

export const isSupportedExtensionProfile = (profile: ExtensionProfilePin): boolean => {
  const supported = SUPPORTED_EXTENSION_PROFILES[profile.provider];
  return sameExtensionProfile(profile, supported);
};
