// React wrapper components binding PortOS live telemetry props to greeble canvas renderers.

import { memo, useMemo } from 'react';
import GreebleCanvas from './GreebleCanvas.jsx';
import {
  renderGauge,
  renderNetworkTopology,
  renderPressureBank,
  renderRadar,
  renderRelayBank,
  renderRings,
  renderScope,
} from './greebleInstruments.js';

export const GreebleGauge = memo(function GreebleGauge({
  value,
  min = 0,
  max = 100,
  warn = null,
  critical = null,
  tone = 'accent',
  label = '',
  animate = false,
  width = 76,
  height = 76,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ value, min, max, warn, critical, tone, label }),
    [value, min, max, warn, critical, tone, label],
  );
  return (
    <GreebleCanvas
      render={renderGauge}
      renderProps={renderProps}
      animate={animate}
      width={width}
      height={height}
      className={className}
      title={title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreebleRings = memo(function GreebleRings({
  rings,
  tone = 'accent',
  active = false,
  width = 56,
  height = 56,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ rings, tone, active }),
    [rings, tone, active],
  );
  return (
    <GreebleCanvas
      render={renderRings}
      renderProps={renderProps}
      animate={active}
      width={width}
      height={height}
      className={className}
      title={title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreeblePressureBank = memo(function GreeblePressureBank({
  channels,
  title = '',
  tone = 'accent',
  animate = false,
  width = '100%',
  height = 64,
  className = '',
  tooltip,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ channels, title, tone }),
    [channels, title, tone],
  );
  return (
    <GreebleCanvas
      render={renderPressureBank}
      renderProps={renderProps}
      animate={animate}
      width={width}
      height={height}
      className={className}
      title={tooltip || title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreebleRelayBank = memo(function GreebleRelayBank({
  slots,
  title = '',
  tone = 'accent',
  animate = false,
  width = '100%',
  height = 38,
  className = '',
  tooltip,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ slots, title, tone }),
    [slots, title, tone],
  );
  return (
    <GreebleCanvas
      render={renderRelayBank}
      renderProps={renderProps}
      animate={animate}
      width={width}
      height={height}
      className={className}
      title={tooltip || title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreebleScope = memo(function GreebleScope({
  values,
  min = null,
  max = null,
  tone = 'accent',
  label = '',
  unit = '',
  live = false,
  width = 148,
  height = 46,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ values, min, max, tone, label, unit, live }),
    [values, min, max, tone, label, unit, live],
  );
  return (
    <GreebleCanvas
      render={renderScope}
      renderProps={renderProps}
      animate={live}
      width={width}
      height={height}
      className={className}
      title={title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreebleRadar = memo(function GreebleRadar({
  blips,
  tone = 'success',
  sweeping = true,
  width = 58,
  height = 58,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const renderProps = useMemo(
    () => ({ blips, tone, sweeping }),
    [blips, tone, sweeping],
  );
  return (
    <GreebleCanvas
      render={renderRadar}
      renderProps={renderProps}
      animate={sweeping}
      width={width}
      height={height}
      className={className}
      title={title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});

export const GreebleNetworkTopology = memo(function GreebleNetworkTopology({
  selfLabel = 'SELF',
  peers = [],
  width = '100%',
  height = 116,
  className = '',
  title,
  ariaLabel,
  decorative = false,
}) {
  const hasLiveTraffic = useMemo(
    () => peers.some((p) => p.status === 'online'),
    [peers],
  );
  const renderProps = useMemo(
    () => ({ selfLabel, peers }),
    [selfLabel, peers],
  );
  return (
    <GreebleCanvas
      render={renderNetworkTopology}
      renderProps={renderProps}
      animate={hasLiveTraffic}
      width={width}
      height={height}
      className={className}
      title={title}
      ariaLabel={ariaLabel}
      decorative={decorative}
    />
  );
});
