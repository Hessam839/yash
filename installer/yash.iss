#define AppName "YASH"
#ifndef AppVersion
  #error "Pass /DAppVersion=<package.json version>"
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
ChangesEnvironment=yes

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Code]
const
  EnvironmentKey = 'Environment';
  PathOwnerKey = 'Software\YASH\InstallerPath';

// ponytail: compare literal PATH entries; expand environment aliases only if needed.
function PathEntryName(Entry: string): string;
begin
  Entry := RemoveQuotes(Trim(Entry));
  Result := RemoveBackslashUnlessRoot(Entry);
end;

function FindPathEntry(Path, Dir: string; var First, Count: Integer): Boolean;
var
  Last: Integer;
begin
  First := 1;
  for Last := 1 to Length(Path) + 1 do
  begin
    if (Last > Length(Path)) or (Copy(Path, Last, 1) = ';') then
    begin
      Count := Last - First;
      if CompareText(PathEntryName(Copy(Path, First, Count)), PathEntryName(Dir)) = 0 then
      begin
        Result := True;
        Exit;
      end;
      First := Last + 1;
    end;
  end;
  Result := False;
end;

procedure AddUserPath;
var
  Dir, Path: string;
  First, Count: Integer;
begin
  Dir := ExpandConstant('{app}');
  if (Pos(';', Dir) > 0) or (Pos('%', Dir) > 0) then
    RaiseException('Cannot add this installation directory to user PATH: ' + Dir);
  if not RegQueryStringValue(HKCU, EnvironmentKey, 'Path', Path) then
  begin
    if RegValueExists(HKCU, EnvironmentKey, 'Path') then
      RaiseException('Could not read user PATH.');
    Path := '';
  end;
  if FindPathEntry(Path, Dir, First, Count) then
    Exit;
  if Path <> '' then
    Path := Path + ';';
  if not RegWriteStringValue(HKCU, PathOwnerKey, Dir, '') then
    RaiseException('Could not record ownership of YASH user PATH entry.');
  if not RegWriteExpandStringValue(HKCU, EnvironmentKey, 'Path', Path + Dir) then
  begin
    RegDeleteValue(HKCU, PathOwnerKey, Dir);
    RaiseException('Could not update user PATH.');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Dir, Path: string;
  First, Count: Integer;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  Dir := ExpandConstant('{app}');
  if not RegValueExists(HKCU, PathOwnerKey, Dir) then
    Exit;
  if not RegQueryStringValue(HKCU, EnvironmentKey, 'Path', Path) then
  begin
    if RegValueExists(HKCU, EnvironmentKey, 'Path') then
    begin
      Log('Could not read user PATH during uninstall.');
      Exit;
    end;
  end
  else if FindPathEntry(Path, Dir, First, Count) then
  begin
    if First > 1 then
    begin
      First := First - 1;
      Count := Count + 1;
    end
    else if Count < Length(Path) then
      Count := Count + 1;
    Delete(Path, First, Count);
    if not RegWriteExpandStringValue(HKCU, EnvironmentKey, 'Path', Path) then
    begin
      Log('Could not remove YASH from user PATH.');
      Exit;
    end;
  end;
  RegDeleteValue(HKCU, PathOwnerKey, Dir);
  RegDeleteKeyIfEmpty(HKCU, PathOwnerKey);
end;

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
    AddUserPath;
  end;
end;
