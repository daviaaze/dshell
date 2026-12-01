import {WifiOperationError} from '../operationError';

export {WifiOperationError};

// ── Operation guard ──
//
// NetworkManager runs one activation at a time per device, so connect/disconnect claim their
// device. Forget only touches saved profiles: it claims its SSID on the device and neither
// blocks nor is blocked by activations of other networks. Operations on other devices never conflict.
export type WifiOp = 'connect' | 'disconnect' | 'forget';

interface DeviceOps {
    activation: {ssid: string} | null;
    forgetting: Set<string>;
}

export const deviceOps = new WeakMap<object, DeviceOps>();

export function claimDevice(device: object, kind: WifiOp, ssid: string): () => void {
    let ops = deviceOps.get(device);
    if (!ops) {
        ops = {activation: null, forgetting: new Set()};
        deviceOps.set(device, ops);
    }
    const claimed = ops;
    const busy = () =>
        new WifiOperationError(
            'Outra operação Wi-Fi está em andamento. Aguarde e tente novamente.'
        );
    if (kind === 'forget') {
        if (claimed.forgetting.has(ssid) || claimed.activation?.ssid === ssid) throw busy();
        claimed.forgetting.add(ssid);
        return () => claimed.forgetting.delete(ssid);
    }
    if (claimed.activation || claimed.forgetting.has(ssid)) throw busy();
    claimed.activation = {ssid};
    return () => {
        claimed.activation = null;
    };
}

export async function guardedOp(
    wifi: {device: object | null},
    ssid: string,
    kind: WifiOp,
    fn: () => Promise<void>
): Promise<void> {
    const device = wifi.device ?? null;
    if (!device) throw new WifiOperationError('O adaptador Wi-Fi não está mais disponível.');
    const release = claimDevice(device, kind, ssid);
    try {
        await fn();
    } finally {
        release();
    }
}
