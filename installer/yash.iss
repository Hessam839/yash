#define AppName "YASH"
#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef PayloadDir
  #error "Pass /DPayloadDir=<absolute payload directory>"
#endif

[Setup]
AppId={{A1B2C3D4-E5F6-47A8-9012-3456789ABCDE}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=YASH
DefaultDirName={localappdata}\Programs\YASH
DefaultGroupName=YASH
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=dist
OutputBaseFilename=YASH-{#AppVersion}-windows-x64-setup
Compression=lzma
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  ConfigPath: string;
  ConfigContent: string;
begin
  if CurStep = ssPostInstall then
  begin
    ConfigPath := ExpandConstant('{app}\yash.config.json');
    if not FileExists(ConfigPath) then
    begin
      ConfigContent := '{' + #13#10 +
        '  "api": "openai",' + #13#10 +
        '  "provider_name": "",' + #13#10 +
        '  "base_url": "",' + #13#10 +
        '  "model": "",' + #13#10 +
        '  "approval": "ask"' + #13#10 +
        '}' + #13#10;
      if not SaveStringToFile(ConfigPath, ConfigContent, False) then
        RaiseException('Failed to create starter configuration: ' + ConfigPath);
      if not WizardSilent then
        MsgBox('Starter configuration created. Edit yash.config.json next to yash.cmd. ' +
          'Fill in base_url and model using your provider documentation. ' +
          'Set the API key as YASH_API_KEY, not in this file.',
          mbInformation, MB_OK);
    end;
  end;
end;
