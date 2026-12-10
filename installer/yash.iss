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
