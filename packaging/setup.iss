#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef StageDir
  #error StageDir is required
#endif
#ifndef OutputDirPath
  #error OutputDirPath is required
#endif

[Setup]
AppId={{45CA52AF-12AC-4496-B960-29149543E89D}
AppName=Baq tester
AppVersion={#AppVersion}
AppPublisher=Baqdesign.Team
AppPublisherURL=https://t.me/baqdesignTeam
AppSupportURL=https://github.com/Baqdesign-web/baq-tester/issues
AppUpdatesURL=https://github.com/Baqdesign-web/baq-tester/releases
DefaultDirName={localappdata}\Programs\Baq tester
DefaultGroupName=Baq tester
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
WizardStyle=modern
SetupIconFile={#StageDir}\app.ico
UninstallDisplayIcon={app}\Baq tester.exe
OutputDir={#OutputDirPath}
OutputBaseFilename=Baq-tester-Setup-{#AppVersion}-x64
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
AppMutex=Local\BaqTesterInstaller

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Baq tester"; Filename: "{app}\Baq tester.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\Baq tester"; Filename: "{app}\Baq tester.exe"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{group}\Baqdesign.Team — Telegram"; Filename: "https://t.me/baqdesignTeam"

[Run]
Filename: "{app}\Baq tester.exe"; Description: "{cm:LaunchProgram,Baq tester}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\Baq tester.exe"; Parameters: "--quit"; Flags: runhidden waituntilterminated; RunOnceId: "StopBaqTester"
