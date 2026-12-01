export interface MonitorSpec {
    name: string;
    description?: string;
    resolution: string;
    position: string;
    scale: number;
    transform: number;
    vrr: number | null;
    bitdepth?: 8 | 10 | null;
    cm?: string | null;
    sdrbrightness?: number | null;
    sdrsaturation?: number | null;
    disabled: boolean;
    mirror?: string | null;
}

export interface OutputInfo extends MonitorSpec {
    mirror: string | null;
    id: number;
    enabled: boolean;
    dpms: boolean;
    width: number;
    height: number;
    x: number;
    y: number;
    modes: {width: number; height: number; refreshRate: number}[];
}

export interface Layout {
    monitors: MonitorSpec[];
    workspaces: Record<number, string>;
    auto?: boolean;
}
