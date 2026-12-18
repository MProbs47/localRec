import { t } from "../i18n";
import type { SessionSnapshot } from "../session/sessionSnapshot";
import type { DeviceState } from "./deviceState";
import { formatTimer } from "./format";
import { LineInJack } from "./LineInJack";
import { LocaleSwitch } from "./LocaleSwitch";
import type { Mode } from "./ModeToggle";
import { Steps } from "./Steps";

/** Head: title + subtitle left, mic + LED right. */
export function DeviceHead() {
  return (
    <header className="device__head">
      <div className="device__title-block">
        <h1 className="device__title">
          {t("header.brandLocal")}
          <span className="device__title-rec">{t("header.brandRec")}</span>
        </h1>
        <div className="device__hairline" role="presentation" />
        <p className="device__subtitle">{t("header.subtitleTagline")}</p>
        <p className="device__subtitle">{t("header.subtitleFlightMode")}</p>
      </div>
      <div className="device__head-right">
        <div className="device__head-actions">
          <LocaleSwitch />
        </div>
        <div className="device__mic">
          <span className="mic-grille" aria-hidden="true" />
          <span className="led" aria-hidden="true" />
        </div>
      </div>
    </header>
  );
}

interface DeviceFootProps {
  deviceState: DeviceState;
  modelReady: boolean;
  session: SessionSnapshot;
  mode: Mode;
  recording: boolean;
  elapsedMs: number;
}

/** Foot: steps + jack left, timer + status right. */
export function DeviceFoot({
  deviceState,
  modelReady,
  session,
  mode,
  recording,
  elapsedMs,
}: DeviceFootProps) {
  return (
    <footer className="device__foot">
      <div className="foot__left">
        <LineInJack />
        <Steps
          deviceState={deviceState}
          modelReady={modelReady}
          finalizing={session.finalizing}
          output={session.output}
          mode={mode}
          annotation={session.annotation.status}
          saveFailed={session.saveFailed}
        />
      </div>
      <div className="foot__right">
        {recording && <span className="device__rec">{t("device.recBadge")}</span>}
        <span className="device__timer">
          {formatTimer(recording || deviceState === "stopped" ? elapsedMs : 0)}
        </span>
        <span className="device__status">{t("device.status")}</span>
      </div>
    </footer>
  );
}
