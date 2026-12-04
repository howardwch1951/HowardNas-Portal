/**
 * HowardNas Portal - 共用頂部導覽列元件
 */
const PortalHeader = {
  name: 'PortalHeader',
  props: {
    currentTab: {
      type: String,
      default: 'home'
    }
  },
  setup(props) {
    const { ref, computed, onMounted, nextTick } = Vue;

    const cachedAuth = JSON.parse(localStorage.getItem('portal_auth_cache') || 'null');
    const auth = ref(cachedAuth || { email: '', nickname: '', tabs: ['home'], permissions: {} });
    const temperature = ref(42);
    const isLogoutConfirmOpen = ref(false);

    const isSuperAdmin = computed(() => auth.value.isSuperAdmin === true);
    const hasTab = (tab) => isSuperAdmin.value || auth.value.tabs?.includes(tab);
    const canRead = (key) => isSuperAdmin.value || auth.value.permissions?.[key]?.read === true;

    const userDisplayName = computed(() => {
      const nick = (auth.value.nickname || '').trim();
      const email = auth.value.email || '';
      return nick ? nick : email;
    });

    const fetchMe = async () => {
      try {
        const res = await fetch('/api/auth/me');
        const data = await res.json();
        auth.value = data;
        localStorage.setItem('portal_auth_cache', JSON.stringify(data));
      } catch (e) {}
    };

    const fetchTemp = async () => {
      try {
        const res = await fetch('/api/metrics');
        const data = await res.json();
        if (data.temperature) temperature.value = data.temperature;
      } catch (e) {}
    };

    // Access 工作階段失效時，回應可能是登入頁 HTML。
    const checkAuthStatus = async () => {
      try {
        const res = await fetch('/api/auth/me', { method: 'GET', cache: 'no-cache' });
        const contentType = res.headers.get("content-type");
        if (!contentType || !contentType.includes("application/json")) {
          localStorage.removeItem('portal_auth_cache');
          window.location.href = '/cdn-cgi/access/logout';
        }
      } catch (e) {}
    };

    // 交由 Cloudflare Access 結束登入工作階段。
    const confirmLogout = () => {
      window.location.href = '/cdn-cgi/access/logout';
    };

    onMounted(async () => {
      await fetchMe();
      await fetchTemp();
      setInterval(fetchTemp, 10000);
      setInterval(checkAuthStatus, 60000); 
      nextTick(() => {
        if (window.lucide) window.lucide.createIcons();
      });
    });

    return {
      auth, temperature, isSuperAdmin, hasTab, canRead, userDisplayName, 
      isLogoutConfirmOpen, confirmLogout
    };
  },
  template: `
    <div>
      <header class="glass p-3 sm:p-4 rounded-2xl flex flex-col lg:flex-row justify-between items-center gap-3 lg:gap-4 relative z-10 w-full overflow-hidden">
        
        <!-- 左側：Logo 與手機端溫度 -->
        <div class="flex items-center justify-between w-full lg:w-auto gap-3 flex-shrink-0">
          <a href="index.html" class="flex items-center gap-2.5 cursor-pointer group flex-shrink-0">
            <i data-lucide="server" class="w-6 h-6 sm:w-7 sm:h-7 text-blue-500 group-hover:scale-110 transition flex-shrink-0"></i>
            <h1 class="text-lg sm:text-xl font-black bg-clip-text text-transparent bg-gradient-to-r from-blue-400 via-indigo-400 to-cyan-300 whitespace-nowrap">
              HowardNas Portal
            </h1>
          </a>

          <!-- 手機/平板小螢幕溫度顯示 -->
          <div v-if="canRead('sys_load')" class="flex lg:hidden items-center gap-1.5 text-xs text-slate-300 whitespace-nowrap bg-slate-800/80 px-2.5 py-1 rounded-lg border border-slate-700/60 flex-shrink-0">
            <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            <span>{{ temperature }}°C</span>
          </div>
        </div>

        <!-- 可水平捲動的導覽頁籤 -->
        <nav class="flex items-center gap-1 bg-slate-800/80 p-1 rounded-xl border border-slate-700/60 w-full lg:w-auto overflow-x-auto no-scrollbar flex-shrink justify-start lg:justify-center">
          <a href="index.html" 
             :class="currentTab === 'home' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="layout-dashboard" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>首頁</span>
          </a>

          <a v-if="hasTab('social_housing')" href="social-housing.html" 
             :class="currentTab === 'social_housing' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="home" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>社宅APP</span>
          </a>

          <a v-if="hasTab('dyson_fan')" href="dyson.html" 
             :class="currentTab === 'dyson_fan' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="fan" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>Dyson風扇</span>
          </a>
		  
          <a v-if="hasTab('tv_remote')" href="tv-remote.html" 
             :class="currentTab === 'tv_remote' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="tv" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>電視遙控器</span>
          </a>

          <a v-if="hasTab('docker_log')" href="docker-logs.html" 
             :class="currentTab === 'docker_log' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="terminal" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>Docker Log</span>
          </a>

          <a v-if="hasTab('admin_perm')" href="admin.html" 
             :class="currentTab === 'admin_perm' ? 'bg-blue-600 text-white font-bold shadow-md shadow-blue-500/20' : 'text-slate-400 hover:text-slate-200'"
             class="px-2.5 sm:px-3 py-1.5 rounded-lg text-xs sm:text-sm flex items-center gap-1.5 whitespace-nowrap transition flex-shrink-0">
            <i data-lucide="shield-check" class="w-3.5 h-3.5 sm:w-4 sm:h-4 flex-shrink-0"></i>
            <span>權限管理</span>
          </a>
        </nav>

        <!-- 桌面版溫度、使用者與登出 -->
        <div class="flex items-center justify-between lg:justify-end gap-2 text-xs text-slate-400 w-full lg:w-auto flex-shrink-0">
          
          <!-- 大螢幕溫度顯示 -->
          <div v-if="canRead('sys_load')" class="hidden xl:flex items-center gap-1.5 bg-slate-800/60 px-2.5 py-1.5 rounded-xl border border-slate-700/60 text-slate-300 flex-shrink-0">
            <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
            <span>溫度：<b class="text-slate-100">{{ temperature }}°C</b></span>
          </div>

          <!-- 使用者身分 -->
          <div class="flex items-center gap-1.5 bg-slate-800/70 px-2.5 py-1.5 rounded-xl border border-slate-700/60 flex-shrink-0 max-w-full">
            <span class="text-slate-200 font-bold whitespace-nowrap" :title="auth.email">{{ userDisplayName }}</span>
            <span v-if="isSuperAdmin" class="bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] px-1.5 py-0.5 rounded font-bold whitespace-nowrap">超級管理員</span>
            <span v-else class="bg-blue-500/20 text-blue-300 border border-blue-500/40 text-[10px] px-1.5 py-0.5 rounded font-bold whitespace-nowrap">一般使用者</span>
          </div>


          <button @click="isLogoutConfirmOpen = true" class="px-3 py-1.5 bg-rose-600/20 hover:bg-rose-600/40 text-rose-300 border border-rose-500/40 rounded-xl flex items-center gap-1.5 transition flex-shrink-0 cursor-pointer whitespace-nowrap shadow-sm">
            <i data-lucide="log-out" class="w-3.5 h-3.5 flex-shrink-0"></i>
            <span>登出</span>
          </button>
        </div>
      </header>

      <!-- 確認登出視窗 -->
      <div v-if="isLogoutConfirmOpen" class="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 z-50">
        <div class="glass-modal p-6 rounded-2xl max-w-sm w-full space-y-4 border border-slate-700 shadow-2xl">
          <div class="flex items-center gap-3">
            <div class="p-2 rounded-xl bg-amber-500/20 text-amber-400">
              <i data-lucide="log-out" class="w-6 h-6"></i>
            </div>
            <h3 class="text-base font-bold text-slate-100">登出確認</h3>
          </div>
          <p class="text-sm text-slate-300 leading-relaxed">確定要退出目前登入的 HowardNas 系統嗎？</p>
          <div class="flex justify-end gap-2 pt-2">
            <button @click="isLogoutConfirmOpen = false" class="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs transition">
              取消
            </button>
            <button @click="confirmLogout" class="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-medium transition">
              確定登出
            </button>
          </div>
        </div>
      </div>
    </div>
  `
};