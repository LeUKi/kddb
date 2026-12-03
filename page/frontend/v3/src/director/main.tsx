import { createRoot } from 'react-dom/client'
import '../../../src/styles.css'
import './director.css'
import { Director } from './Director'

createRoot(document.getElementById('root')!).render(<Director />)
