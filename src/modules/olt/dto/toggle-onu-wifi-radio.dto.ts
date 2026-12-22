import { IsBoolean } from 'class-validator';

/** Enciende/apaga el radio WiFi de una ONU (ambas bandas juntas, ver GenieAcsClient.setWifiRadioEnabled). */
export class ToggleOnuWifiRadioDto {
  @IsBoolean()
  enabled: boolean;
}
