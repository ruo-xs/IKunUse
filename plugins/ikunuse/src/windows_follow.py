"""Optional Windows integration for the IKunUse desktop."""
from pathlib import Path
from hashlib import sha256
import subprocess
import sys
import pywintypes
import win32api
import win32con
import win32event
import win32gui
import win32process
import winerror
from win32com.shell import shell, shellcon

STARTUP=Path(shell.SHGetFolderPath(0,shellcon.CSIDL_STARTUP,0,0))/'IKunUse - ChatGPT.lnk'
CHOICE=Path(shell.SHGetFolderPath(0,shellcon.CSIDL_LOCAL_APPDATA,0,0))/'IKunUse'/'follow-choice'
DESKTOP=Path(__file__).resolve().with_name('desktop.py')
PYTHON=Path(sys.executable).with_name('pythonw.exe')
ARGS=['-B',str(DESKTOP),'--watch']
INSTANCE=r'Local\IKunUse.'+sha256(str(DESKTOP).lower().encode()).hexdigest()[:16]

def shortcut():
    from win32com.client import Dispatch
    return Dispatch('WScript.Shell').CreateShortcut(str(STARTUP))

def ours(link):
    return Path(link.TargetPath)==PYTHON and link.Arguments==subprocess.list2cmdline(ARGS)

def configure(enable, initial=False):
    # Serialize first-run setup and explicit changes across simultaneous sessions.
    lock=win32event.CreateMutex(None,False,r'Local\IKunUse.Configure')
    if win32event.WaitForSingleObject(lock,5000)==win32event.WAIT_TIMEOUT:
        sys.exit('正在设置悬浮窗，请稍后重试')
    try:
        apply_choice(enable,initial)
    finally:
        win32event.ReleaseMutex(lock)

def apply_choice(enable, initial):
    if initial and CHOICE.exists(): return
    link=shortcut()
    if STARTUP.exists() and not ours(link):
        sys.exit(f'启动项已被其他安装占用，请检查 {STARTUP}')
    CHOICE.parent.mkdir(parents=True,exist_ok=True)
    if not enable:
        STARTUP.unlink(missing_ok=True)
        CHOICE.write_text('off',encoding='ascii')
        return
    if not PYTHON.exists(): sys.exit('找不到 pythonw.exe')
    link.TargetPath=str(PYTHON)
    link.Arguments=subprocess.list2cmdline(ARGS)
    link.WorkingDirectory=str(DESKTOP.parent)
    link.Description='IKunUse 随 ChatGPT 主窗口启动和关闭'
    if not initial or not STARTUP.exists(): link.Save()
    subprocess.Popen([PYTHON,*ARGS],cwd=DESKTOP.parent)
    CHOICE.write_text('on',encoding='ascii')

def chatgpt_open():
    found=False
    def check(hwnd,_):
        nonlocal found
        if found: return
        try:
            if not win32gui.IsWindowVisible(hwnd) or win32gui.GetWindow(hwnd,win32con.GW_OWNER): return
            if win32gui.GetWindowLong(hwnd,win32con.GWL_EXSTYLE)&win32con.WS_EX_TOOLWINDOW: return
            pid=win32process.GetWindowThreadProcessId(hwnd)[1]
            process=win32api.OpenProcess(0x1000,False,pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            found=Path(win32process.GetModuleFileNameEx(process,0)).name.lower()=='chatgpt.exe'
        except win32api.error:
            pass  # Window disappeared or belongs to an inaccessible process.
    win32gui.EnumWindows(check,None)
    return found

class Follow:
    def __init__(self):
        self.present=False
        self.stamp=None
        self.enabled=False
        self.show=win32event.CreateEvent(None,False,False,INSTANCE+'.Show')
        self.history=win32event.CreateEvent(None,False,False,INSTANCE+'.History')
        self.mutex=win32event.CreateMutex(None,False,INSTANCE+'.Desktop')
        self.primary=win32api.GetLastError()!=winerror.ERROR_ALREADY_EXISTS

    def request(self,argv):
        if '--watch' not in argv:
            win32event.SetEvent(self.history if '--history' in argv else self.show)

    def poll(self,app,ui):
        try:
            stamp=STARTUP.stat().st_mtime_ns
            if self.stamp!=stamp:
                self.enabled=ours(shortcut())
                self.stamp=stamp
        except (OSError,pywintypes.com_error):
            self.stamp=None
            self.enabled=False
        present=self.enabled and chatgpt_open()
        if self.present and not present:
            ui.history.close()
            ui.floating.close()
        idle=not ui.floating.isVisible() and not ui.history.isVisible()
        if idle: ui.shutdown()
        history=win32event.WaitForSingleObject(self.history,0)==win32event.WAIT_OBJECT_0
        manual=win32event.WaitForSingleObject(self.show,0)==win32event.WAIT_OBJECT_0
        if history or manual or (present and not self.present):
            ui.show_float()
            ui.refresh()
            if history: ui.history.open(None)
        elif idle and not self.enabled:
            app.quit()
        self.present=present

if __name__=='__main__':
    if sys.argv[1:] not in (['--enable'],['--disable'],['--default']): sys.exit('Use --enable or --disable')
    enable=sys.argv[1]!='--disable'
    if enable: from PySide6 import QtWidgets, QtSvg
    configure(enable,initial=sys.argv[1]=='--default')
    print('ChatGPT follow enabled' if enable else 'ChatGPT follow disabled',STARTUP)
