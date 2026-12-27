"""Bound autoregressive idle motion age across requests, independent of model tensors."""

# 12 seconds at the AvatarForcing 25fps output rate. Only generated idle frames
# count, not wall time spent thinking, playing held frames, or speaking.
IDLE_REANCHOR_FRAMES = 300


class IdleAnchorClock:
    def __init__(self, interval_frames=IDLE_REANCHOR_FRAMES):
        self.interval_frames = interval_frames
        self.frames = 0
        self.epoch = 0

    @property
    def due(self):
        return self.frames >= self.interval_frames

    def advance(self, count, *, anchored=False):
        self.frames = count if anchored else self.frames + count
        if anchored:
            self.epoch += 1

    def reset(self):
        self.frames = 0
        self.epoch += 1
