import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { ElLoading, ElMessage, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/loading/style/css'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import { Plus, VideoPause, VideoPlay, RefreshRight, FolderOpened, Delete, Folder, Close } from '@element-plus/icons-vue'
const ElementPlusIconsVue = { Plus, VideoPause, VideoPlay, RefreshRight, FolderOpened, Delete, Folder, Close }
import App from './App.vue'
import i18n from './i18n'
import './styles.css'

const app = createApp(App)
app.use(createPinia())
app.use(i18n)
app.use(ElLoading)
app.use(ElMessage)
app.use(ElMessageBox)
for (const [name, comp] of Object.entries(ElementPlusIconsVue)) {
  app.component(name, comp)
}
app.mount('#app')
